import type { DatabaseTransaction } from '@scani/db';
import { createSessionLockClient } from '@scani/db/connection';
import {
  type AccountCashFundingInput,
  type AccountCashFundingReport,
  accountCashFundingReportSchema,
  answerIsOwedFor,
  parseAccountCashFundingInput,
  TRANSFER_REVIEW_CREATED_SOURCE,
  type TransferReviewSplit,
  transferReviewSplitSchema,
} from '@scani/shared';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Container, Service } from 'typedi';
import { DRIFT_GROWTH_KIND } from '../../lib/balances/drift-rows';
import { customTokenVisibleTo } from '../../lib/custom-token-visibility';
import { INFLOW_KINDS } from '../../lib/transfer-matching';
import {
  type CashFundingCandidate,
  type CashFundingPart,
  HoldingTransactionRepository,
} from '../../repositories/HoldingTransactionRepository';
import {
  BALANCE_COPY_ORIGIN,
  mapLegacyEntry,
  SYNC_CAPTURE_SOURCE,
} from '../foundation/legacy-ledger-kinds';

export class AccountCashFundingNotFoundError extends Error {
  constructor() {
    super('Funding selection or link unavailable.');
  }
}
export class AccountCashFundingDataError extends Error {
  constructor() {
    super('Recorded funding is unavailable. Please try again.');
  }
}
type Coverage = AccountCashFundingReport['coverage'];
type Reason = keyof Coverage['unresolvedReasons'];
type Exclusion = keyof Coverage['nonFundingReasons'];
type Row = CashFundingCandidate;
type Assignment = {
  parts: CashFundingPart[];
  reason?: Reason;
  exclusion?: Exclusion;
  cost?: { value: string; tokenId: string; identity: string };
  otherCost?: boolean;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const W = 4096;
const READ_MS = 5000;
const abs = (s: string) => (s.startsWith('-') ? s.slice(1) : s);
const identity = (r: Row) =>
  r.feeOf ?? r.metadataFeeOf ?? r.settlesTransactionId ?? r.groupId ?? r.id;
const groups = (r: Row) =>
  [r.groupId, r.transferGroupId, r.swapGroupId].filter((s): s is string => s !== null);
const refs = (r: Row) =>
  [r.settlesTransactionId, r.feeOf, r.metadataFeeOf].filter(
    (s): s is string => s !== null && UUID.test(s)
  );

const legacyMapping = (r: Row) =>
  r.kind && r.source
    ? mapLegacyEntry({
        id: r.id,
        kind: r.kind,
        source: r.source,
        transferGroupId: r.transferGroupId,
        swapGroupId: r.swapGroupId,
        settlesTransactionId: r.settlesTransactionId,
        priceNative: r.priceNative,
        priceNativeTokenId: r.priceNativeTokenId,
        metadataIncome: r.metadataIncome,
        metadataFeeOf: r.metadataFeeOf,
      })
    : null;

@Service()
export class AccountCashFundingService {
  private readonly ledger = Container.get(HoldingTransactionRepository);
  async read(userId: string, raw: AccountCashFundingInput): Promise<AccountCashFundingReport> {
    const started = performance.now();
    const at = new Date();
    const input = parseAccountCashFundingInput(raw, at);
    const remaining = () => {
      const n = Math.floor(READ_MS - (performance.now() - started));
      if (n <= 0) throw new AccountCashFundingDataError();
      return n;
    };
    let expired = false;
    const acquisition = new AbortController();
    const own = createSessionLockClient(() => {}, {
      signal: acquisition.signal,
      connectTimeoutMs: remaining(),
    });
    const timer = setTimeout(() => {
      expired = true;
      acquisition.abort();
      void own.end({ timeout: 0 }).catch(() => {});
    }, remaining());
    try {
      // This client inherits the deployed TLS configuration; none of this report's SQL is logged.
      const db = drizzle(own, { logger: false });
      const result = await db.transaction(
        async (tx) => {
          const execute = tx.execute.bind(tx);
          tx.execute = (async (query: Parameters<typeof tx.execute>[0]) => {
            if (expired) throw new AccountCashFundingDataError();
            await execute(
              sql`select pg_catalog.set_config('statement_timeout',${String(remaining())},true)`
            );
            remaining();
            const result = await execute(query);
            remaining();
            return result;
          }) as typeof tx.execute;
          const [mode] = await tx.execute(
            sql`select current_setting('transaction_isolation') isolation,current_setting('transaction_read_only') read_only`
          );
          if (mode?.isolation !== 'repeatable read' || mode?.read_only !== 'on')
            throw new AccountCashFundingDataError();
          const [selection] =
            await tx.execute(sql`select tokens.symbol,tokens.name from accounts join account_types on account_types.id=accounts.type_id cross join tokens join token_types on token_types.id=tokens.type_id
      where accounts.id=${input.accountId}::uuid and accounts.user_id=${userId}::uuid and not accounts.is_hidden and account_types.class='asset'
      and tokens.id=${input.currencyId}::uuid and token_types.code='fiat' and ${customTokenVisibleTo(userId)} limit 1`);
          if (!selection) throw new AccountCashFundingNotFoundError();
          const start = new Date(`${input.month}-01T00:00:00.000Z`);
          const end = new Date(start);
          end.setUTCMonth(end.getUTCMonth() + 1);
          const effective = Math.min(at.getTime(), end.getTime());
          const window = {
            fromInclusive: start.toISOString(),
            monthEndExclusive: end.toISOString(),
            effectiveTo: new Date(effective).toISOString(),
            effectiveToInclusive: effective < end.getTime(),
            durationMs: effective - start.getTime(),
          };
          const candidates = await this.ledger.findCashFundingCandidates(
            { ...input, userId, window, limit: W + 1 },
            tx
          );
          if (candidates.length > W) throw new AccountCashFundingDataError();
          const all = new Map(candidates.map((r) => [r.id, r]));
          let frontier = candidates;
          for (let round = 0; round < 2; round++) {
            const rowIds = new Set<string>();
            const feeTargets = new Set<string>();
            const groupIds = new Set<string>();
            const naturalKeys: { source: string; accountId: string; externalId: string }[] = [];
            const ownedGroups = new Set([...all.values()].flatMap(groups));
            for (const r of frontier) {
              for (const id of refs(r))
                if (!all.has(id)) {
                  if (id === r.settlesTransactionId) rowIds.add(id);
                  else if (!ownedGroups.has(id)) feeTargets.add(id);
                }
              for (const id of groups(r)) groupIds.add(id);
              if (
                r.ledgerKind === 'trade_leg' ||
                r.kind === 'buy' ||
                r.kind === 'sell' ||
                r.feeQuantity !== null
              )
                groupIds.add(r.id);
              if (r.metadataSettles && r.source)
                naturalKeys.push({
                  source: r.source,
                  accountId: r.accountId,
                  externalId: r.metadataSettles,
                });
              const split = this.split(r);
              if (split?.some((part) => part.decision === 'fee')) groupIds.add(r.id);
              if (split)
                for (const p of split)
                  if (p.matchTransactionId && !all.has(p.matchTransactionId))
                    rowIds.add(p.matchTransactionId);
              if (rowIds.size + feeTargets.size + groupIds.size + naturalKeys.length > W * 5)
                throw new AccountCashFundingDataError();
            }
            if (!rowIds.size && !feeTargets.size && !groupIds.size && !naturalKeys.length) break;
            for (const id of [...rowIds, ...feeTargets]) groupIds.add(id);
            if (rowIds.size + feeTargets.size + groupIds.size + naturalKeys.length > W * 5)
              throw new AccountCashFundingDataError();
            const evidence = await this.ledger.findCashFundingEvidence(
              {
                userId,
                keys: {
                  rowIds: [...rowIds],
                  feeTargets: [...feeTargets],
                  groupIds: [...groupIds],
                  naturalKeys,
                },
                seenIds: [...all.keys()],
                at,
                limit: W - all.size + 1,
              },
              tx
            );
            if (evidence.length > W - all.size) throw new AccountCashFundingDataError();
            for (const r of evidence) all.set(r.id, r);
            frontier = evidence;
            if (!frontier.length) break;
          }
          await this.authorizeDestinations(userId, candidates, tx);
          const pairedAccounts = await this.pairedSplitAccounts(candidates, all, tx, remaining);
          const assignments = new Map<string, Assignment>();
          for (const r of candidates) {
            remaining();
            assignments.set(r.id, this.classify(r, all, pairedAccounts));
          }
          for (const row of candidates) {
            const cost = assignments.get(row.id)?.cost;
            if (
              cost &&
              row.groupId &&
              [...all.values()].some(
                (v) => v.kind === 'fee' && (v.feeOf ?? v.metadataFeeOf) === row.groupId
              )
            )
              cost.identity = row.groupId;
          }
          const costOwners = new Map<string, string[]>();
          for (const row of candidates) {
            const cost = assignments.get(row.id)?.cost;
            if (cost && row.kind !== 'fee') {
              const key = JSON.stringify([cost.identity, cost.tokenId]);
              costOwners.set(key, [...(costOwners.get(key) ?? []), row.id]);
            }
          }
          for (const [key, owners] of costOwners) {
            remaining();
            if (owners.length > 1)
              for (const a of assignments.values())
                if (a.cost && JSON.stringify([a.cost.identity, a.cost.tokenId]) === key)
                  a.reason = 'conflicting-facts';
          }
          // Excluded evidence can dispute a cost's identity, never supply its monetary amount.
          for (const r of candidates) {
            remaining();
            const a = assignments.get(r.id)!;
            if (a.reason || !a.cost) continue;
            const duplicates = [...all.values()].filter(
              (v) =>
                v.kind === 'fee' &&
                identity(v) === a.cost!.identity &&
                v.tokenId === a.cost!.tokenId
            );
            if (duplicates.some((v) => v.quantity === null || abs(v.quantity) !== a.cost!.value))
              a.reason = 'conflicting-facts';
            for (const duplicate of duplicates) {
              const other = assignments.get(duplicate.id);
              if (other && duplicate.id !== r.id) {
                if (a.reason) other.reason = a.reason;
                else if (other.cost) other.cost = undefined;
              }
            }
          }
          const coverage: Coverage = {
            unresolvedCandidates: 0,
            unresolvedReasons: {
              'unknown-kind': 0,
              'conflicting-facts': 0,
              'missing-link': 0,
              'invalid-quantity': 0,
              'invalid-split': 0,
              'imputed-movement': 0,
              'unsupported-link': 0,
            },
            nonFundingReasons: {
              'internal-movement': 0,
              income: 0,
              opening: 0,
              correction: 0,
              'synthetic-arrival': 0,
              return: 0,
              zero: 0,
            },
            otherCurrencyCostCandidates: 0,
          };
          const parts: CashFundingPart[] = [];
          for (const r of candidates) {
            remaining();
            const a = assignments.get(r.id)!;
            if (a.reason) {
              coverage.unresolvedCandidates++;
              coverage.unresolvedReasons[a.reason]++;
              continue;
            }
            if (a.exclusion) coverage.nonFundingReasons[a.exclusion]++;
            if (a.otherCost) coverage.otherCurrencyCostCandidates++;
            parts.push(...a.parts);
            if (a.cost)
              parts.push({
                candidateId: r.id,
                portion: 'cost',
                incoming: '0',
                outgoing: '0',
                ownedTransferIncoming: '0',
                ownedTransferOutgoing: '0',
                fees: a.cost.value,
              });
          }
          const known = await this.ledger.sumCashFundingParts(parts, tx);
          const envelope = {
            ...input,
            symbol: String(selection.symbol),
            name: String(selection.name),
            generatedAt: at.toISOString(),
            window,
            coverage,
            known,
          };
          return accountCashFundingReportSchema.parse(
            coverage.unresolvedCandidates
              ? { ...envelope, status: 'partial', totals: null }
              : { ...envelope, status: 'complete', totals: known }
          );
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' }
      );
      remaining();
      if (expired) throw new AccountCashFundingDataError();
      return result;
    } catch (error) {
      if (
        error instanceof AccountCashFundingNotFoundError ||
        error instanceof AccountCashFundingDataError
      )
        throw error;
      if (error instanceof Error && error.message === 'Funding link unavailable.')
        throw new AccountCashFundingNotFoundError();
      throw new AccountCashFundingDataError();
    } finally {
      clearTimeout(timer);
      acquisition.abort();
      await own.end({ timeout: 0 });
    }
  }
  private split(r: Row): TransferReviewSplit | null {
    if (r.transferReview !== 'split' || r.invalidSplit || !r.splitSumMatches) return null;
    const result = transferReviewSplitSchema.safeParse(r.transferReviewSplit);
    return result.success ? result.data : null;
  }
  private splitArrival(source: Row, target: Row, role: 'paired' | 'internal' = 'paired'): boolean {
    if (
      !target.kind ||
      !target.source ||
      !(INFLOW_KINDS as readonly string[]).includes(target.kind) ||
      target.quantity === null ||
      target.quantity === '0' ||
      target.quantity.startsWith('-') ||
      target.tokenId !== source.tokenId ||
      target.invalidFact ||
      target.invalidSplit ||
      target.invalidFeeQuantity ||
      target.transferReview !== null ||
      target.swapGroupId ||
      target.settlesTransactionId ||
      target.metadataSettles ||
      target.feeOf ||
      target.metadataFeeOf ||
      (role === 'paired' && target.source === TRANSFER_REVIEW_CREATED_SOURCE) ||
      (role === 'internal' &&
        (target.source !== TRANSFER_REVIEW_CREATED_SOURCE || target.externalId !== source.id)) ||
      (target.source === SYNC_CAPTURE_SOURCE && target.sourceMetadataOrigin === BALANCE_COPY_ORIGIN)
    )
      return false;
    const mapped = legacyMapping(target)!;
    if (mapped.excluded !== null) return false;
    if (
      (mapped.ledgerKind && target.ledgerKind && mapped.ledgerKind !== target.ledgerKind) ||
      (mapped.kindSubtype && target.kindSubtype && mapped.kindSubtype !== target.kindSubtype) ||
      (mapped.groupId && target.groupId && mapped.groupId !== target.groupId)
    )
      return false;
    const kind = target.ledgerKind ?? mapped.ledgerKind;
    if (kind !== 'inflow' && kind !== 'transfer_in') return false;
    const sourceGroups = groups(source),
      targetGroups = groups(target);
    return (
      (!sourceGroups.length && !targetGroups.length) ||
      sourceGroups.some((id) => targetGroups.includes(id))
    );
  }
  private async pairedSplitAccounts(
    candidates: Row[],
    all: Map<string, Row>,
    tx: DatabaseTransaction,
    remaining: () => number
  ): Promise<Map<string, string>> {
    const byGroup = new Map<string, Row[]>();
    for (const row of all.values()) {
      remaining();
      for (const group of new Set(groups(row))) {
        const members = byGroup.get(group) ?? [];
        members.push(row);
        byGroup.set(group, members);
      }
    }
    const accounts = new Map<string, string>();
    const checks: { id: string; expected: string; arrivals: string[] }[] = [];
    const claimed = new Map<string, string>();
    const ambiguous = new Set<string>();
    let work = 0;
    for (const source of candidates) {
      remaining();
      const split = this.split(source);
      const paired = split?.find((part) => part.decision === 'paired');
      if (!paired) continue;
      const target = all.get(paired.matchTransactionId!);
      const group = source.transferGroupId ?? source.groupId;
      if (!target || !group || !this.splitArrival(source, target)) continue;
      const arrivals: Row[] = [];
      const internalParts = new Set<number>();
      const identities = new Set<string>();
      let valid = true;
      for (const row of byGroup.get(group) ?? []) {
        remaining();
        if (row.id === source.id) continue;
        if (row.kind === 'fee') {
          const mapped = legacyMapping(row);
          const parent = row.feeOf ?? row.metadataFeeOf ?? row.settlesTransactionId;
          if (
            mapped?.excluded === null &&
            (row.ledgerKind ?? mapped.ledgerKind) === 'fee' &&
            row.quantity?.startsWith('-') &&
            !row.invalidFact &&
            !row.invalidFeeQuantity &&
            (parent === source.id || parent === group)
          )
            continue;
          valid = false;
          break;
        }
        if (row.source === TRANSFER_REVIEW_CREATED_SOURCE) {
          const matches = split!.flatMap((part, index) =>
            part.decision === 'internal' &&
            part.destination?.accountId === row.accountId &&
            (!part.destination.holdingId || part.destination.holdingId === row.holdingId) &&
            part.quantity === row.quantity
              ? [index]
              : []
          );
          if (
            matches.length !== 1 ||
            internalParts.has(matches[0]!) ||
            !this.splitArrival(source, row, 'internal')
          ) {
            valid = false;
            break;
          }
          internalParts.add(matches[0]!);
          continue;
        }
        if (!this.splitArrival(source, row)) {
          valid = false;
          break;
        }
        const key =
          row.externalId === null
            ? row.id
            : JSON.stringify([row.source, row.accountId, row.externalId]);
        if (identities.has(key)) {
          valid = false;
          break;
        }
        identities.add(key);
        arrivals.push(row);
      }
      if (
        !valid ||
        !arrivals.some((row) => row.id === target.id) ||
        new Set(arrivals.map((row) => row.accountId)).size !== 1
      )
        continue;
      for (const row of arrivals) {
        const owner = claimed.get(row.id);
        if (owner && owner !== source.id) {
          ambiguous.add(owner);
          ambiguous.add(source.id);
        }
        claimed.set(row.id, source.id);
      }
      work += arrivals.length;
      if (work > W) throw new AccountCashFundingDataError();
      accounts.set(source.id, target.accountId);
      checks.push({
        id: source.id,
        expected: paired.quantity,
        arrivals: arrivals.map((row) => row.quantity!),
      });
    }
    const supported = checks.filter((check) => !ambiguous.has(check.id));
    if (!supported.length) return new Map();
    const verified =
      await tx.execute(sql`select p.id from jsonb_to_recordset(${JSON.stringify(supported)}::jsonb)
      p(id uuid,expected numeric,arrivals jsonb)
      where p.expected=(select sum(q.value::numeric) from jsonb_array_elements_text(p.arrivals) q(value))`);
    return new Map(verified.map((row: { id: string }) => [row.id, accounts.get(row.id)!]));
  }
  private async authorizeDestinations(userId: string, rows: Row[], tx: DatabaseTransaction) {
    const targets = rows.flatMap((r) =>
      (this.split(r) ?? []).flatMap((p) => (p.destination ? [p.destination] : []))
    );
    if (!targets.length) return;
    const found =
      await tx.execute(sql`select v.account_id,v.holding_id,accounts.id valid_account,holdings.id valid_holding
   from jsonb_to_recordset(${JSON.stringify(targets.map((t) => ({ account_id: t.accountId, holding_id: t.holdingId })))}::jsonb) v(account_id uuid,holding_id uuid)
   left join accounts on accounts.id=v.account_id and accounts.user_id=${userId}::uuid
   left join holdings on holdings.id=v.holding_id and holdings.account_id=accounts.id and holdings.user_id=${userId}::uuid and holdings.token_id=${rows[0]!.tokenId}::uuid`);
    if (
      found.some(
        (r: {
          valid_account: string | null;
          holding_id: string | null;
          valid_holding: string | null;
        }) => !r.valid_account || (r.holding_id && !r.valid_holding)
      )
    )
      throw new AccountCashFundingNotFoundError();
  }
  private classify(
    r: Row,
    all: Map<string, Row>,
    pairedAccounts: ReadonlyMap<string, string>
  ): Assignment {
    const unresolved = (reason: Reason): Assignment => ({ parts: [], reason });
    const excluded = (exclusion: Exclusion): Assignment => ({ parts: [], exclusion });
    if (r.quantity === null || r.invalidFeeQuantity) return unresolved('invalid-quantity');
    if (r.invalidFact) return unresolved('unsupported-link');
    if (r.invalidSplit || (r.transferReview === 'split' && !this.split(r)))
      return unresolved('invalid-split');
    if (!r.kind || !r.source) return unresolved('unknown-kind');
    const legacy = legacyMapping(r)!;
    if (
      legacy.excluded === null &&
      legacy.ledgerKind &&
      r.ledgerKind &&
      legacy.ledgerKind !== r.ledgerKind
    )
      return unresolved('conflicting-facts');
    if (
      legacy.excluded === null &&
      ((legacy.kindSubtype && r.kindSubtype && legacy.kindSubtype !== r.kindSubtype) ||
        (legacy.feeOf && r.feeOf && legacy.feeOf !== r.feeOf) ||
        ((r.transferGroupId || r.swapGroupId) &&
          legacy.groupId &&
          r.groupId &&
          legacy.groupId !== r.groupId))
    )
      return unresolved('conflicting-facts');
    const kind = r.ledgerKind ?? (legacy.excluded === null ? legacy.ledgerKind : null);
    if (
      r.transferReview === 'split' &&
      (!answerIsOwedFor(r.kind) ||
        !r.quantity.startsWith('-') ||
        (kind !== 'outflow' && kind !== 'transfer_out') ||
        r.swapGroupId ||
        r.settlesTransactionId ||
        r.metadataSettles ||
        r.feeOf ||
        r.metadataFeeOf)
    )
      return unresolved('invalid-split');
    if (r.source === SYNC_CAPTURE_SOURCE && r.sourceMetadataOrigin === BALANCE_COPY_ORIGIN)
      return unresolved('imputed-movement');
    if (r.kind === 'opening_balance') return excluded('opening');
    if (r.kind === 'correction') return excluded('correction');
    if (r.source === TRANSFER_REVIEW_CREATED_SOURCE) return excluded('synthetic-arrival');
    if (r.kind === DRIFT_GROWTH_KIND) return excluded('return');
    if (r.kind === 'drift_in' || r.kind === 'drift_out' || kind === 'unexplained_difference')
      return unresolved('imputed-movement');
    if (kind === 'income' || kind === 'derivative_pnl') return excluded('income');
    if (kind === 'corporate_action') return unresolved('unsupported-link');
    if (r.quantity === '0') return excluded('zero');
    if (
      (['inflow', 'transfer_in'].includes(kind ?? '') && r.quantity.startsWith('-')) ||
      (['outflow', 'transfer_out', 'fee'].includes(kind ?? '') && !r.quantity.startsWith('-'))
    )
      return unresolved('conflicting-facts');
    const rowRefs = refs(r);
    const rowGroups = groups(r);
    const related = [...all.values()].filter((v) => {
      if (v.id === r.id) return false;
      return (
        rowRefs.includes(v.id) ||
        refs(v).includes(r.id) ||
        rowGroups.some((g) => groups(v).includes(g)) ||
        groups(v).includes(r.id) ||
        rowGroups.includes(v.id) ||
        ((r.feeOf ?? r.metadataFeeOf) !== null &&
          groups(v).includes((r.feeOf ?? r.metadataFeeOf)!)) ||
        (r.metadataSettles !== null &&
          v.externalId === r.metadataSettles &&
          v.source === r.source &&
          v.accountId === r.accountId)
      );
    });
    for (const peer of related.filter((v) => v.kind !== 'fee')) {
      if (peer.invalidFact || peer.invalidSplit || peer.quantity === null)
        return unresolved('unsupported-link');
      if (peer.kind && peer.source) {
        const mapped = legacyMapping(peer)!;
        if (
          mapped.excluded === null &&
          mapped.ledgerKind &&
          ((peer.ledgerKind && mapped.ledgerKind !== peer.ledgerKind) ||
            (mapped.kindSubtype && peer.kindSubtype && mapped.kindSubtype !== peer.kindSubtype) ||
            (mapped.feeOf && peer.feeOf && mapped.feeOf !== peer.feeOf))
        )
          return unresolved('conflicting-facts');
      }
    }
    if (r.settlesTransactionId && !all.has(r.settlesTransactionId))
      return unresolved('missing-link');
    if (
      r.metadataSettles &&
      !related.some(
        (v) =>
          v.externalId === r.metadataSettles && v.source === r.source && v.accountId === r.accountId
      )
    )
      return unresolved('missing-link');
    const assignment: Assignment = { parts: [] };
    const add = (quantity: string, out: boolean, owned: boolean, portion: string) =>
      assignment.parts.push({
        candidateId: r.id,
        portion,
        incoming: out ? '0' : quantity,
        outgoing: out ? quantity : '0',
        ownedTransferIncoming: owned && !out ? quantity : '0',
        ownedTransferOutgoing: owned && out ? quantity : '0',
        fees: '0',
      });
    if (r.transferReview === 'split') {
      for (const [i, p] of this.split(r)!.entries()) {
        if (p.decision === 'fee') {
          assignment.cost = { value: p.quantity, tokenId: r.tokenId, identity: r.id };
          continue;
        }
        if (p.decision === 'untracked' || p.decision === 'left_control')
          add(p.quantity, true, false, String(i));
        else {
          if (p.decision === 'internal' && p.destination?.holdingId === r.holdingId)
            return unresolved('invalid-split');
          const account =
            p.decision === 'internal' ? p.destination?.accountId : pairedAccounts.get(r.id);
          if (!account) return unresolved('invalid-split');
          if (account !== r.accountId) add(p.quantity, true, true, String(i));
        }
      }
    } else if (kind === 'trade_leg') {
      if (
        !related.some(
          (v) =>
            v.accountId === r.accountId &&
            v.quantity !== null &&
            v.quantity !== '0' &&
            v.quantity.startsWith('-') !== r.quantity!.startsWith('-') &&
            (v.ledgerKind === 'trade_leg' ||
              ['buy', 'sell', 'swap_in', 'swap_out', 'settle_in', 'settle_out'].includes(
                v.kind ?? ''
              ))
        )
      )
        return unresolved('missing-link');
      if (related.some((v) => v.accountId !== r.accountId && v.kind !== 'fee'))
        return unresolved('conflicting-facts');
      assignment.exclusion = 'internal-movement';
    } else if (kind === 'fee') {
      if (!related.length) return unresolved('missing-link');
      if (
        related.some((v) => {
          const mapped = legacyMapping(v);
          const parentKind = v.ledgerKind ?? (mapped?.excluded === null ? mapped.ledgerKind : null);
          return parentKind === 'income' || parentKind === 'derivative_pnl';
        })
      )
        return excluded('income');
      assignment.cost = { value: abs(r.quantity), tokenId: r.tokenId, identity: identity(r) };
      assignment.exclusion = 'internal-movement';
    } else if (
      kind === 'transfer_in' ||
      kind === 'transfer_out' ||
      r.transferGroupId ||
      r.swapGroupId
    ) {
      const peers = related.filter((v) => v.kind !== 'fee');
      if (
        !peers.some((v) => {
          const mapped = legacyMapping(v);
          const peerKind = v.ledgerKind ?? (mapped?.excluded === null ? mapped.ledgerKind : null);
          return (
            v.quantity !== null &&
            v.quantity !== '0' &&
            v.quantity.startsWith('-') !== r.quantity!.startsWith('-') &&
            ['transfer_in', 'transfer_out', 'inflow', 'outflow'].includes(peerKind ?? '')
          );
        })
      )
        return unresolved('missing-link');
      const other = peers.some((v) => v.accountId !== r.accountId);
      if (other) add(abs(r.quantity), r.quantity.startsWith('-'), true, 'all');
      else assignment.exclusion = 'internal-movement';
    } else if (kind === 'inflow' || kind === 'outflow') {
      if (r.transferReview && !['untracked', 'left_control'].includes(r.transferReview))
        return unresolved('missing-link');
      add(abs(r.quantity), kind === 'outflow', false, 'all');
    } else return unresolved('unknown-kind');
    if (r.feeQuantity !== null) {
      if (r.feeQuantity.startsWith('-') || !r.feeTokenId) return unresolved('invalid-quantity');
      if (r.feeQuantity !== '0') {
        if (r.feeTokenId !== r.tokenId) assignment.otherCost = true;
        else if (assignment.cost && assignment.cost.value !== r.feeQuantity)
          return unresolved('conflicting-facts');
        else assignment.cost = { value: r.feeQuantity, tokenId: r.tokenId, identity: r.id };
      }
    }
    return assignment;
  }
}
