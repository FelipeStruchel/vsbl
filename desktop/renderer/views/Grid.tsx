// desktop/renderer/views/Grid.tsx
import { useEffect, useRef } from "react";
import type { RemotePeer } from "../state/store.js";

function GridTile({ id, stream, username }: { id: string; stream: MediaStream; username: string }): JSX.Element {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream;
  }, [stream]);
  return (
    <div className="grid-tile" data-peer={id}>
      <video ref={videoRef} autoPlay playsInline muted={id === "self"} />
      <span className="grid-tile__username">{username}</span>
    </div>
  );
}

export function Grid({
  peers,
  selfStream,
  selfUsername,
}: {
  peers: ReadonlyMap<string, RemotePeer>;
  /** My own active capture, if I'm currently sharing -- shown as one more
   * tile in the same grid rather than a separate preview element, so
   * watching myself and watching everyone else feels like the same thing. */
  selfStream: MediaStream | null;
  selfUsername: string;
}): JSX.Element {
  const sharingPeers = [...peers.entries()].filter(([, p]) => p.stream !== null);
  if (sharingPeers.length === 0 && !selfStream) {
    return <p className="grid grid--empty">Ninguém está compartilhando a tela ainda.</p>;
  }
  return (
    <div className="grid">
      {selfStream && <GridTile id="self" stream={selfStream} username={`${selfUsername || "Anônimo"} (você)`} />}
      {sharingPeers.map(([id, peer]) => (
        <GridTile key={id} id={id} stream={peer.stream!} username={peer.username} />
      ))}
    </div>
  );
}
