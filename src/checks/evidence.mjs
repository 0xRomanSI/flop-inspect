import { finding } from '../model.mjs';

const HASH = /^0x[0-9a-f]{64}$/i;
const SIG = /^0x[0-9a-f]{128}$/i;
const bytes = hex => Buffer.from(hex.slice(2), 'hex');
const isHash = value => typeof value === 'string' && HASH.test(value);

function quantity(value, bits) {
  if (typeof value !== 'string' || !/^\d{1,39}$/.test(value)) return null;
  const n = BigInt(value);
  return n < (1n << BigInt(bits)) ? n : null;
}

function report(kind, outcome, code, title, summary, data = {}) {
  return {
    findings: [finding({ code, category: kind,
      severity: { verified: 'ok', rejected: 'fail', unavailable: 'warn' }[outcome],
      confidence: outcome === 'unavailable' ? 'unknown' : 'confirmed', title, summary })],
    data: { [kind]: { outcome, ...data } },
    errors: [],
  };
}

export async function verifyReceiptEvidence(bundle) {
  const gn = quantity(bundle?.aggregateGn, 128);
  const payable = quantity(bundle?.payableRaw, 128);
  if (![bundle?.agentPublicKey, bundle?.channelId, bundle?.finalRoot].every(isHash) || gn === null || payable === null ||
      typeof bundle?.signature !== 'string' || !SIG.test(bundle.signature)) {
    return report('receipt', 'rejected', 'RECEIPT_MALFORMED', 'Invalid cooperative receipt input',
      'Provide the public key, 32-byte channel ID and root, decimal quantities and a 64-byte signature.');
  }
  let signatureValid;
  try {
    const { computeChannel } = await import('@flop-labs/sdk');
    await computeChannel.ready();
    signatureValid = computeChannel.verifyReceipt(bytes(bundle.agentPublicKey), bytes(bundle.channelId),
      bytes(bundle.finalRoot), gn, payable, bytes(bundle.signature));
  } catch {
    return report('receipt', 'unavailable', 'RECEIPT_VERIFIER_UNAVAILABLE', 'Receipt verifier unavailable',
      'Check the installed official SDK and supported Node.js runtime.');
  }
  return report('receipt', signatureValid ? 'verified' : 'rejected',
    signatureValid ? 'RECEIPT_SIGNATURE_VALID' : 'RECEIPT_SIGNATURE_INVALID',
    signatureValid ? 'Cooperative receipt signature verifies' : 'Cooperative receipt signature failed verification',
    'Verification covers the channel ID, final root, aggregate G_n and payable amount under the supplied agent key. The key must be bound to the channel separately.',
    { evidenceBasis: 'cryptographic_signature', signatureValid, agentKeyBasis: 'caller_supplied',
      channelKeyBound: false, transcriptVerified: false, authenticatedFinality: false,
      channelId: bundle.channelId, finalRoot: bundle.finalRoot, aggregateGn: String(gn), payableRaw: String(payable) });
}

const U32_MAX = 0xffff_ffff;
/** A JSON number that the signed encoding represents exactly as an unsigned 32-bit integer. */
export const isU32 = value => Number.isSafeInteger(value) && value >= 0 && value <= U32_MAX;
/** A JSON number that the signed u64 timestamp encoding represents exactly (safe nonnegative integer). */
export const isExactU64 = value => Number.isSafeInteger(value) && value >= 0;

/**
 * The checkpoint tuple's numeric fields, checked against the exact domains the SDK's signed encoding
 * uses (u32 height, spec version and index; u64 milliseconds). The encoding normalizes other values
 * with `>>> 0` and truncation, so a signature over the normalized tuple would not authenticate the
 * value as supplied. Returns the offending field names.
 */
export function checkpointDomainViolations(artifact) {
  return [['blockNumber', isU32], ['specVersion', isU32], ['checkpointIndex', isU32], ['blockTimeMs', isExactU64]]
    .filter(([field, valid]) => !valid(artifact?.[field])).map(([field]) => field);
}

export async function verifyCheckpointEvidence(artifact, anchor, profile) {
  const chainIds = profile.network === 'devnet' ? ['flop_devnet_ts', profile.chainId] : [profile.chainId];
  const supportedChain = chainIds.includes(anchor?.chainId);
  const authorities = anchor?.authorities;
  if (!supportedChain || !isHash(anchor?.authoritySetHash) || !isU32(anchor?.referenceBlock) || !Array.isArray(authorities) || authorities.length < 1 || authorities.length > 512 ||
      !authorities.every(row => isHash(row?.authorityId) && quantity(row?.stake, 128) > 0n)) {
    return report('checkpoint', 'rejected', 'CHECKPOINT_TRUST_INVALID', 'Checkpoint trust input is invalid',
      'Supply an independently trusted chain ID, reference height, ordered public authorities, stake weights and authority set hash.');
  }
  const outOfDomain = checkpointDomainViolations(artifact);
  if (!artifact || typeof artifact !== 'object' || outOfDomain.length) {
    return report('checkpoint', 'rejected', 'CHECKPOINT_FIELD_OUT_OF_DOMAIN', 'Checkpoint numeric fields are outside the signed encoding',
      `${outOfDomain.join(', ') || 'The artifact'} must be ${outOfDomain.includes('blockTimeMs') && outOfDomain.length === 1 ? 'a nonnegative safe integer' : 'an integer the signed encoding represents exactly (u32 height, spec version and index; nonnegative safe-integer milliseconds)'}. The tuple is rejected before signature verification, because a signature over the normalized encoding would not authenticate the value as supplied.`,
      { fields: outOfDomain });
  }
  if (artifact.blockNumber > anchor.referenceBlock) {
    return report('checkpoint', 'rejected', 'CHECKPOINT_HEIGHT_INVALID', 'Checkpoint height is invalid',
      'The checkpoint height must be at or below the independently supplied reference height.');
  }
  if (artifact.proof?.kind === 'aleph_justification') {
    return report('checkpoint', 'unavailable', 'CHECKPOINT_ALEPH_UNSUPPORTED', 'Native AlephBFT verification is unavailable',
      'FLOP Inspect supports committee signatures under a trusted set. Use a qualified finality client for native justifications.');
  }
  if (artifact.proof?.kind !== 'committee_signatures' || !Array.isArray(artifact.proof.signatures) ||
      artifact.proof.signatures.length > authorities.length || !artifact.proof.signatures.every(row =>
        isHash(row?.authorityId) && quantity(row?.stake, 128) > 0n && typeof row?.signature === 'string' && SIG.test(row.signature))) {
    return report('checkpoint', 'rejected', 'CHECKPOINT_PROOF_MALFORMED', 'Checkpoint signature proof is malformed',
      'Supply a bounded SDK-format committee-signatures artifact.');
  }
  const ids = authorities.map(row => row.authorityId.toLowerCase());
  let proof;
  try {
    const sdk = await import('@flop-labs/sdk');
    await sdk.wsReady();
    if (new Set(ids).size !== ids.length || sdk.hashAuthoritySet(ids) !== anchor.authoritySetHash.toLowerCase()) {
      return report('checkpoint', 'rejected', 'CHECKPOINT_AUTHORITY_SET_MISMATCH', 'Trusted authority set hash does not match',
        'Check membership and committee order against the independently trusted authority set.');
    }
    proof = sdk.verifyCheckpoint(artifact, {
      expectedChainId: anchor.chainId, expectedGenesisHash: profile.genesisHash,
      expectedAuthoritySetHash: anchor.authoritySetHash,
      knownCommittee: new Map(ids.map((id, index) => [id, authorities[index].stake])),
      nowBlockNumber: anchor.referenceBlock,
    });
  } catch {
    return report('checkpoint', 'unavailable', 'CHECKPOINT_VERIFIER_UNAVAILABLE', 'Checkpoint verifier unavailable',
      'Confirm the artifact format and installed official SDK.');
  }
  return report('checkpoint', proof.ok ? 'verified' : 'rejected',
    proof.ok ? 'CHECKPOINT_COMMITTEE_VERIFIED' : 'CHECKPOINT_REJECTED',
    proof.ok ? 'Checkpoint committee quorum verified' : 'Checkpoint failed committee verification',
    'The checkpoint is evaluated against the caller’s trusted committee and reference height. The result covers the signed checkpoint tuple.',
    { evidenceBasis: 'caller_trusted_committee', reason: proof.ok ? null : proof.reason,
      authenticatedFinality: proof.ok, block: artifact.blockNumber,
      blockHash: proof.ok ? proof.checkpoint.blockHash : null,
      stateRoot: proof.ok ? proof.checkpoint.stateRoot : null, stateInclusionVerified: false });
}

export async function verifyReadinessEvidence(bundle, profile) {
  const identity = bundle?.modelIdentity;
  const names = [identity?.requestedSlug, identity?.registryModel, identity?.registryVersion, identity?.backendModelName];
  if (![bundle?.minerAccountId, bundle?.enclaveKey, identity?.modelHash,
      identity?.decodePolicyHash, identity?.measuredRoot].every(isHash) ||
      !names.every(value => typeof value === 'string' && value.length >= 1 && value.length <= 256) ||
      !Number.isInteger(identity?.precision) || identity.precision < 0 || identity.precision > 5 ||
      typeof bundle?.evidence?.challenge !== 'string' || !/^[a-f0-9]{64}$/.test(bundle.evidence.challenge)) {
    return report('readiness', 'rejected', 'READINESS_EVIDENCE_MALFORMED', 'Invalid saved readiness evidence',
      'Provide a saved SDK info proof and the expected public miner account, enclave key and model identity.');
  }
  let checked;
  try {
    const { computeChannel } = await import('@flop-labs/sdk');
    await computeChannel.ready();
    checked = computeChannel.verifySessionInfoEvidence(bundle.evidence, {
      genesisHash: bytes(profile.genesisHash), account: bytes(bundle.minerAccountId), enclaveKey: bytes(bundle.enclaveKey),
      modelIdentity: { ...identity, modelHash: bytes(identity.modelHash),
        decodePolicyHash: bytes(identity.decodePolicyHash), measuredRoot: bytes(identity.measuredRoot) },
    });
  } catch {
    return report('readiness', 'unavailable', 'READINESS_VERIFIER_UNAVAILABLE', 'Readiness verifier unavailable',
      'Check the evidence format and installed official SDK.');
  }
  return report('readiness', checked ? 'verified' : 'rejected',
    checked ? 'READINESS_SIGNATURE_VALID' : 'READINESS_SIGNATURE_INVALID',
    checked ? 'Saved miner readiness proof verifies' : 'Saved miner readiness proof failed verification',
    'The signature binds the saved challenge and expected identity. A saved proof leaves present capacity, endpoint authorization and caller-supplied identity provenance open.',
    { evidenceBasis: 'cryptographic_signature', signatureValid: Boolean(checked),
      liveReadiness: 'unverified', endpointAuthorized: false, identityBasis: 'caller_supplied',
      signedImage: checked && summarizeBuild(checked.image), signedBackend: checked && summarizeBuild(checked.backend) });
}

function summarizeBuild(build) {
  if (!build) return null;
  return { version: /^[a-z0-9.+-]{1,48}$/i.test(build.version) ? build.version : null,
    revision: /^[a-f0-9]{7,64}$/i.test(build.revision) ? build.revision : null };
}
