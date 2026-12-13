/**
 * Local copies of the two dsh-llm helpers this plugin relied on until DSH 0.2.2:
 * `assertUsableApiKey` and `normalizeApiKey`. DSH 0.3.0 no longer exports
 * either symbol (its own credential checks moved behind the credentials
 * service), so the transport invariant is restated here: an API key must be a
 * non-empty string of printable ASCII, because `fetch` refuses to build a
 * `Authorization` header from anything else — a local refusal beats an opaque
 * provider 401.
 * @module dsh-provider-alias/api-key
 */
import { INVALID_CREDENTIAL_CODE, LlmError } from "@deepseek-ai/dsh-llm";

/**
 * Every byte a header can carry. Latin-1 is excluded deliberately: a header
 * could carry it, but no provider issues such a key, and admitting it trades a
 * local, explained refusal for an opaque 401.
 */
export const LEGAL_API_KEY = /^[\x21-\x7E]+$/;

/**
 * Judge one *supplied* API key, trimming surrounding whitespace first.
 * @param raw - the key as typed, stored, or exported.
 * @returns `{ ok: true, value }` with the trimmed key, or `{ ok: false, reason }`.
 */
export function normalizeApiKey(raw) {
	const value = String(raw ?? "").trim();
	if (value.length === 0) return { ok: false, reason: "empty" };
	if (!LEGAL_API_KEY.test(value)) return { ok: false, reason: "illegalCharacters" };
	return { ok: true, value };
}

/**
 * Return the usable form of one supplied key, or throw before a request is built.
 * @param raw - the key as read from the credential service or the environment.
 * @param pkg - record scope named in the message (`provider-alias`).
 * @param ref - the credential reference the key was resolved from.
 * @returns the trimmed, usable key.
 * @throws LlmError with `INVALID_CREDENTIAL_CODE` when the key is blank or unusable.
 */
export function assertUsableApiKey(raw, pkg, ref) {
	const checked = normalizeApiKey(raw);
	if (checked.ok) return checked.value;
	throw new LlmError(
		checked.reason === "empty"
			? `${pkg}: the API key resolved from ${ref} is blank; set ${ref} to the raw key (the web Models page writes it) or export it in the launching environment`
			: `${pkg}: the API key resolved from ${ref} contains characters no HTTP header can carry; set ${ref} to the raw key alone (the web Models page writes it)`,
		INVALID_CREDENTIAL_CODE,
	);
}
