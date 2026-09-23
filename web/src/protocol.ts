// Wire contract — MUST match signaling/src/app.ts event payloads.
export interface PeerInfo { id: string; isOwner: boolean; sharing: boolean; username: string }
export interface IceServer { urls: string | string[]; username?: string; credential?: string }
export interface RoomJoined {
  selfId: string;
  isOwner: boolean;
  username: string;
  roomCreated: boolean;
  peers: PeerInfo[];
  iceServers: IceServer[];
}
export interface PeerJoined { id: string; isOwner: boolean; sharing: boolean; username: string }
export interface PeerLeft { id: string }
export interface PeerSharing { id: string }
export interface PeerStoppedSharing { id: string }
export interface SignalMsg { from: string; data: any }
export interface ErrorMsg { code: string; message: string }
