/** `If-None-Match` lists entity tags separated by commas; a weak match is enough for a GET. */
export function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const bare = (tag: string) => tag.trim().replace(/^W\//, '');
  const wanted = bare(etag);
  return header.split(',').some(tag => bare(tag) === wanted);
}
