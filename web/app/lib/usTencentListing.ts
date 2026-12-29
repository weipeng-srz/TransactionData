// The exchange suffix is a provider routing key, not a listing-exchange
// attestation. Verify the exact symbol (including share class) and currency.
export function tencentUSListing(body: string, code: string) {
  const match = /^\s*v_us([\w.-]+)="([^"]+)";?\s*$/.exec(body);
  const fields = match?.[2].split("~");
  const listing = fields?.[2] ?? "";
  const suffix = listing.slice(code.length);
  if (!fields || match?.[1] !== code || !listing.startsWith(code) || !/^\.(?:OQ|AM|N)$/.test(suffix)
    || fields[0] !== "200" || fields[35] !== "USD") return;
  return { fields, listing, suffix };
}
