//! Pieces shared by the send and receive paths: RTCP forwarding interceptor, bandwidth-estimate
//! publisher, codec tables and ICE-server conversion.
use rtc::interceptor::{
    Attribute, BandwidthEstimator, EstimatorStats, Interceptor, Packet, PacketReport, Slot, StreamInfo,
    TaggedPacket,
};
use rtc::peer_connection::configuration::media_engine::{MIME_TYPE_H264, MIME_TYPE_OPUS};
use rtc::peer_connection::transport::RTCIceServer;
use rtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest;
use rtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use rtc::rtcp::receiver_report::ReceiverReport;
use rtc::rtp_transceiver::rtp_sender::{RTCRtpCodec, RTCRtpCodecParameters, RTCPFeedback};
use rtc::sansio::Protocol;
use rtc::shared::error::Error;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

/// Slot of the application-most interceptor (same value as webrtc-rs's rtcp-processing example).
pub fn forwarder_slot() -> Slot {
    Slot::from(14_000)
}

// ---------------------------------------------------------------- RTCP forwarding

/// Marks inbound PLI / FIR / ReceiverReport for the application (inbound RTCP otherwise stops at
/// the end of the interceptor chain; webrtc-rs only surfaces what an interceptor marked).
#[derive(Default)]
pub struct RtcpForwarder {
    read_queue: VecDeque<TaggedPacket>,
    write_queue: VecDeque<TaggedPacket>,
}

fn wanted(p: &Box<dyn rtc::rtcp::Packet>) -> bool {
    let a = p.as_any();
    a.is::<PictureLossIndication>() || a.is::<FullIntraRequest>() || a.is::<ReceiverReport>()
}

impl Protocol<TaggedPacket, TaggedPacket, ()> for RtcpForwarder {
    type Rout = TaggedPacket;
    type Wout = TaggedPacket;
    type Eout = ();
    type Error = Error;
    type Time = Instant;

    fn handle_read(&mut self, mut msg: TaggedPacket) -> Result<(), Self::Error> {
        if let Packet::Rtcp(packets) = &msg.message.packet {
            let keep: Vec<Box<dyn rtc::rtcp::Packet>> = packets.iter().filter(|p| wanted(p)).cloned().collect();
            if keep.is_empty() {
                return Ok(());
            }
            msg.message.packet = Packet::Rtcp(keep);
            msg.message.add(Attribute::DeliverToApplication);
        }
        self.read_queue.push_back(msg);
        Ok(())
    }
    fn poll_read(&mut self) -> Option<Self::Rout> {
        self.read_queue.pop_front()
    }
    fn handle_write(&mut self, msg: TaggedPacket) -> Result<(), Self::Error> {
        self.write_queue.push_back(msg);
        Ok(())
    }
    fn poll_write(&mut self) -> Option<Self::Wout> {
        self.write_queue.pop_front()
    }
}

impl Interceptor for RtcpForwarder {
    fn bind_local_stream(&mut self, _info: &StreamInfo) {}
    fn unbind_local_stream(&mut self, _info: &StreamInfo) {}
    fn bind_remote_stream(&mut self, _info: &StreamInfo) {}
    fn unbind_remote_stream(&mut self, _info: &StreamInfo) {}
}

/// Classifies a forwarded batch: (pli_or_fir, max_fraction_lost_of_receiver_reports).
pub fn classify(packets: &[Box<dyn rtc::rtcp::Packet>]) -> (u32, Option<u8>) {
    let mut keyreq = 0;
    let mut lost: Option<u8> = None;
    for p in packets {
        let a = p.as_any();
        if a.is::<PictureLossIndication>() || a.is::<FullIntraRequest>() {
            keyreq += 1;
        } else if let Some(rr) = a.downcast_ref::<ReceiverReport>() {
            for r in &rr.reports {
                lost = Some(lost.map_or(r.fraction_lost, |l| l.max(r.fraction_lost)));
            }
        }
    }
    (keyreq, lost)
}

// ---------------------------------------------------------------- bandwidth estimate

/// Delegates to `inner` and publishes its target (bits/s, f64 bits in an atomic) after each update.
pub struct ReportingEstimator<E: BandwidthEstimator> {
    inner: E,
    target: Arc<AtomicU64>,
}

impl<E: BandwidthEstimator> ReportingEstimator<E> {
    pub fn new(inner: E) -> (Self, Arc<AtomicU64>) {
        let target = Arc::new(AtomicU64::new(inner.target_bitrate().to_bits()));
        let h = Arc::clone(&target);
        (Self { inner, target }, h)
    }
    fn publish(&self) {
        self.target.store(self.inner.target_bitrate().to_bits(), Ordering::Relaxed);
    }
}

impl<E: BandwidthEstimator> BandwidthEstimator for ReportingEstimator<E> {
    fn on_reports(&mut self, now: Instant, reports: &[PacketReport]) {
        self.inner.on_reports(now, reports);
        self.publish();
    }
    fn target_bitrate(&self) -> f64 {
        self.inner.target_bitrate()
    }
    fn handle_timeout(&mut self, now: Instant) {
        self.inner.handle_timeout(now);
        self.publish();
    }
    fn poll_timeout(&self) -> Option<Instant> {
        self.inner.poll_timeout()
    }
    fn stats(&self) -> EstimatorStats {
        self.inner.stats()
    }
}

// ---------------------------------------------------------------- codecs / ICE

pub const OPUS_PT: u8 = 111;
pub const H264_PT_BASE: u8 = 102;

pub fn h264_codec(profile_level_id: &str, pt: u8) -> RTCRtpCodecParameters {
    RTCRtpCodecParameters {
        rtp_codec: RTCRtpCodec {
            mime_type: MIME_TYPE_H264.to_owned(),
            clock_rate: 90000,
            channels: 0,
            sdp_fmtp_line: format!("level-asymmetry-allowed=1;packetization-mode=1;profile-level-id={profile_level_id}"),
            rtcp_feedback: vec![
                RTCPFeedback { typ: "nack".into(), parameter: "".into() },
                RTCPFeedback { typ: "nack".into(), parameter: "pli".into() },
            ],
        },
        payload_type: pt,
        ..Default::default()
    }
}

pub fn opus_codec() -> RTCRtpCodecParameters {
    RTCRtpCodecParameters {
        rtp_codec: RTCRtpCodec {
            mime_type: MIME_TYPE_OPUS.to_owned(),
            clock_rate: 48000,
            channels: 2,
            sdp_fmtp_line: "minptime=10;useinbandfec=1".to_owned(),
            rtcp_feedback: vec![],
        },
        payload_type: OPUS_PT,
        ..Default::default()
    }
}

/// room-joined.iceServers -> RTCIceServer list (urls may be a string or an array).
pub fn ice_servers(v: &Value, drop_turn: bool) -> Vec<RTCIceServer> {
    let mut out = vec![];
    for s in v.as_array().cloned().unwrap_or_default() {
        let urls: Vec<String> = match &s["urls"] {
            Value::String(u) => vec![u.clone()],
            Value::Array(a) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
            _ => vec![],
        };
        let urls: Vec<String> = urls.into_iter().filter(|u| !(drop_turn && u.starts_with("turn"))).collect();
        if urls.is_empty() {
            continue;
        }
        out.push(RTCIceServer {
            urls,
            username: s["username"].as_str().unwrap_or("").to_owned(),
            credential: s["credential"].as_str().unwrap_or("").to_owned(),
        });
    }
    out
}
