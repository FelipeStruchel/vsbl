// Wire contract — MUST match signaling/src/app.ts event payloads.
export interface PeerInfo { id: string; isHost: boolean }
export interface IceServer { urls: string | string[]; username?: string; credential?: string }
export interface RoomJoined {
  selfId: string;
  isHost: boolean;
  roomCreated: boolean;
  peers: PeerInfo[];
  iceServers: IceServer[];
}
export interface PeerJoined { id: string; isHost: boolean }
export interface PeerLeft { id: string }
export interface SignalMsg { from: string; data: any }
export interface ErrorMsg { code: string; message: string }
