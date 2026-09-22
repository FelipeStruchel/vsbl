export type RoomColor = "manga" | "framboesa" | "menta" | "ceu" | "uva";

const ROOM_COLORS: RoomColor[] = ["manga", "framboesa", "menta", "ceu", "uva"];

const ROOM_WORDS: string[] = [
  "pipoca", "sofa", "cinema", "domingo", "biscoito", "pijama", "cobertor", "almofada",
  "sorvete", "brigadeiro", "pastel", "cafe", "lanche", "madrugada", "sessao", "maratona",
  "pizza", "controle", "fone", "tela", "sinal", "luz", "trilha", "clube",
];

/** FNV-1a, 32-bit. Deterministic across host/viewer without any shared state. */
function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function roomIdentity(slug: string): { name: string; color: RoomColor } {
  const hash = fnv1a(slug);
  const color = ROOM_COLORS[hash % ROOM_COLORS.length];
  const word = ROOM_WORDS[Math.floor(hash / ROOM_COLORS.length) % ROOM_WORDS.length];
  return { name: `${color}-${word}`, color };
}

export function peerColor(peerId: string): RoomColor {
  return ROOM_COLORS[fnv1a(peerId) % ROOM_COLORS.length];
}
