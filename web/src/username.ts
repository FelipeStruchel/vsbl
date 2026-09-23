const KEY = "vsbl-username";

/** No auto-generated fallback here (unlike client-id.ts's UUID) -- an empty
 * string is a valid "nothing saved yet" state, and the server already
 * supplies the fallback ("Anônimo") when no username is sent at all (spec
 * 3 §5). This just remembers whatever the person last typed, if anything. */
export function getSavedUsername(): string {
  return localStorage.getItem(KEY) ?? "";
}

export function saveUsername(name: string): void {
  localStorage.setItem(KEY, name);
}
