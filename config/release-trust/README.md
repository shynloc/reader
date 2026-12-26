# Release runner owner anchor

No Owner key is included in the repository. For an explicitly reviewed deployment image, provide `owner.spki` as exactly 44 bytes of Ed25519 SPKI DER and `owner.sha256` as its lowercase SHA-256 plus a newline. These are public trust inputs, not private keys. Review the exact image digest and the independently controlled host/profile trust before using it. Absence or inconsistency keeps the runner unavailable.
