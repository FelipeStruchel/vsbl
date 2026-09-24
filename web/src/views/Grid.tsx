// web/src/views/Grid.tsx
import { useEffect, useRef, type JSX } from "react";
import type { RemotePeer } from "../state/store.js";
import { attachStream } from "../viewer.js";

function GridTile({
  id, stream, username, muted,
}: {
  id: string;
  stream: MediaStream;
  username: string;
  muted: boolean;
}): JSX.Element {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (videoRef.current) void attachStream(videoRef.current, stream);
  }, [stream]);
  return (
    <div className="grid-tile" data-peer={id}>
      <video ref={videoRef} autoPlay playsInline muted={muted} />
      <span className="grid-tile__username">{username}</span>
    </div>
  );
}

export interface GridProps {
  peers: ReadonlyMap<string, RemotePeer>;
  /** My own active capture, if I'm currently sharing -- shown as one more
   * tile in the same grid, not a separate preview element. */
  selfStream: MediaStream | null;
  selfUsername: string;
  /** Whether remote peers' audio plays -- never applies to my own tile,
   * which is always muted to avoid echo (design §4.4, store.ts §2). */
  audioMuted: boolean;
}

export function Grid({ peers, selfStream, selfUsername, audioMuted }: GridProps): JSX.Element {
  const sharingPeers = [...peers.entries()].filter(([, p]) => p.stream !== null);
  if (sharingPeers.length === 0 && !selfStream) {
    return <p className="grid grid--empty">Ninguém está compartilhando a tela ainda.</p>;
  }
  return (
    <div className="grid">
      {selfStream && (
        <GridTile id="self" stream={selfStream} username={`${selfUsername || "Anônimo"} (você)`} muted />
      )}
      {sharingPeers.map(([id, peer]) => (
        <GridTile key={id} id={id} stream={peer.stream!} username={peer.username} muted={audioMuted} />
      ))}
    </div>
  );
}
