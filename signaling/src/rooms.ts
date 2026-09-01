export interface PeerInfo {
  id: string;
  isHost: boolean;
}

interface Room {
  peers: Map<string, PeerInfo>;
}

export class RoomRegistry {
  private rooms = new Map<string, Room>();
  private index = new Map<string, string>(); // peerId -> slug

  join(slug: string, peerId: string): PeerInfo {
    let room = this.rooms.get(slug);
    if (!room) {
      room = { peers: new Map() };
      this.rooms.set(slug, room);
    }
    const existing = room.peers.get(peerId);
    if (existing) return existing;
    const info: PeerInfo = { id: peerId, isHost: room.peers.size === 0 };
    room.peers.set(peerId, info);
    this.index.set(peerId, slug);
    return info;
  }

  leave(peerId: string): { slug: string; peer: PeerInfo } | null {
    const slug = this.index.get(peerId);
    this.index.delete(peerId);
    if (!slug) return null;
    const room = this.rooms.get(slug);
    const peer = room?.peers.get(peerId);
    if (!room || !peer) return null;
    room.peers.delete(peerId);
    if (room.peers.size === 0) this.rooms.delete(slug);
    return { slug, peer };
  }

  peers(slug: string): PeerInfo[] {
    const room = this.rooms.get(slug);
    return room ? [...room.peers.values()] : [];
  }

  roomOf(peerId: string): string | undefined {
    return this.index.get(peerId);
  }

  sameRoom(a: string, b: string): boolean {
    const ra = this.index.get(a);
    return ra !== undefined && ra === this.index.get(b);
  }
}
