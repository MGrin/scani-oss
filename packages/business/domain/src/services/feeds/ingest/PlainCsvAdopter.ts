import type { DatabaseTransaction } from '@scani/db';
import type { NewHoldingTransaction } from '@scani/db/schema';
import { Decimal } from '@scani/shared';
import { Container, Service } from 'typedi';
import { INFLOW_KINDS, OUTFLOW_KINDS } from '../../../lib/transfer-matching';
import {
  type HeldRow,
  HoldingTransactionRepository,
  type PlainCsvRow,
} from '../../../repositories/HoldingTransactionRepository';
import { type TakenBack, TransferReviewService } from '../../TransferReviewService';
import type { FeedEntry } from '../feed-batch';
import type { LedgerRow } from './ledger-rows';

type Cells = Readonly<Record<string, unknown>>;

/** One row of the file as it is read now, and the money it writes, by id suffix. */
interface FileRow {
  cells: Cells;
  money: Map<string, NewHoldingTransaction>;
  /** Whether it moves shares too. */
  shares: boolean;
}

/** What the plain reading stored for one row of the file: its amount, its charge. */
interface StoredRow {
  place: number;
  base: string;
  cells: Cells;
  rows: PlainCsvRow[];
}

export interface PlainCsvAdoption {
  /** Stored rows of events in this file that stay beside what the file writes now. */
  unmatched: number;
  /**
   * Rows of the file not to write: each is the same event as a stored row that
   * stays, and its key is held by another event the broker gave the same ID.
   */
  standing: Set<string>;
  /** The holdings an adopted row may leave, whose balance then changes too. */
  holdingIds: string[];
  /** When the ledger changed outside the batch's own rows. */
  changedAt: Date[];
  /** Answers and feed rules' arrivals that no longer fit their row and were taken back. */
  answersTakenBack: number;
  /** The accounts those had put money or shares into. */
  accounts: TakenBack['accounts'];
}

/** The suffixes a file's own rows put behind the id of the row they come from. */
const OWN_SUFFIX = /:(?:charge|tax|cash|to)$/;
const AMOUNT_SUFFIXES = [':settle', '', ':cash'];
const CHARGE_SUFFIXES = [':charge', ':fee', ':tax'];
const TRANSFER_KINDS: readonly string[] = [...INFLOW_KINDS, ...OUTFLOW_KINDS];

/** Whether two readings of a row agree in every column both files have. */
function sameCells(a: Cells, b: Cells): boolean {
  const text = (cell: unknown) => String(cell ?? '').trim();
  return Object.keys(a).every((name) => !(name in b) || text(a[name]) === text(b[name]));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the one stored row and the one row of the file under an id can be the
 * same event although a cell differs: the money moved within a day, or is the
 * same amount, whose sign the old reading could not tell. An id found on two
 * unlike events is no proof, and nor is an equal charge, which a broker takes
 * on many of them.
 */
function sameEvent(old: StoredRow, now: FileRow): boolean {
  return old.rows.some((was) =>
    [...now.money].some(
      ([suffix, is]) =>
        withinDay(was, is) ||
        (!isCharge(was) && !CHARGE_SUFFIXES.includes(suffix) && sameSize(was, is))
    )
  );
}

type Movement = Pick<HeldRow, 'quantity' | 'occurredAt'>;

const withinDay = (a: Pick<Movement, 'occurredAt'>, b: Pick<Movement, 'occurredAt'>) =>
  Math.abs(a.occurredAt.getTime() - b.occurredAt.getTime()) < DAY_MS;

const sameSize = (a: Pick<Movement, 'quantity'>, b: Pick<Movement, 'quantity'>) =>
  new Decimal(a.quantity).abs().eq(new Decimal(b.quantity).abs());

const isCharge = (row: PlainCsvRow) => row.externalId.endsWith(':fee');

/**
 * The file's row that stored `row` already stands for although another event
 * holds its key, or null. Only for an event that is this one payment and
 * nothing else, read alike then and now: what is not written is then surely
 * there already.
 */
function standsFor(
  old: StoredRow,
  row: PlainCsvRow,
  now: FileRow,
  heldByKey: ReadonlyMap<string, Movement>
): NewHoldingTransaction | null {
  const [money, ...more] = now.money.values();
  if (!money || more.length > 0 || now.shares || old.rows.length > 1) return null;
  const holder = heldByKey.get(money.externalId);
  if (!holder || withinDay(holder, money) || sameSize(holder, money)) return null;
  const alike =
    sameCells(old.cells, now.cells) &&
    row.tokenId === money.tokenId &&
    withinDay(row, money) &&
    new Decimal(row.quantity).eq(money.quantity);
  return alike ? money : null;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const held = map.get(key);
  if (held) held.push(value);
  else map.set(key, [value]);
}

/**
 * Gives the rows an account holds from a broker's file, once read as a plain
 * bank CSV, the keys the same file's rows carry now, so the upsert after it
 * overwrites them instead of adding a second copy.
 *
 * That reading named a row by its date, amount and place in the file, which no
 * later reading can rebuild, but it kept the raw cells `idFromRaw` reads. It
 * knew only money: one row for the amount and a `:fee` row for the charge. So
 * only a row that is money now takes one over, never one that moves shares.
 * What does not fit surely is left as it is and counted.
 */
@Service()
export class PlainCsvAdopter {
  private readonly ledger = Container.get(HoldingTransactionRepository);
  private readonly reviews = Container.get(TransferReviewService);

  async adopt(
    from: {
      userId: string;
      accountId: string;
      idFromRaw: (raw: Cells) => string | null;
    },
    entries: ReadonlyArray<{ entry: FeedEntry; row: NewHoldingTransaction }>,
    legs: readonly LedgerRow[],
    tx: DatabaseTransaction
  ): Promise<PlainCsvAdoption> {
    const { userId, accountId, idFromRaw } = from;
    const result: PlainCsvAdoption = {
      unmatched: 0,
      standing: new Set(),
      holdingIds: [],
      changedAt: [],
      answersTakenBack: 0,
      accounts: [],
    };
    const sent = [...entries, ...legs].map(({ row }) => row);
    const held = await this.ledger.findHeldByExternalId(
      userId,
      accountId,
      sent.map((row) => row.externalId),
      tx
    );
    await this.releaseChangedKinds(userId, held, sent, result, tx);
    const plain = await this.ledger.findPlainCsvRows(userId, accountId, tx);
    if (plain.length === 0) return result;

    const stored = this.storedRows(plain, idFromRaw);
    const file = this.fileRows(entries, legs, idFromRaw);
    const heldByKey = new Map(held.map((row) => [row.externalId, row]));
    const taken = new Set(heldByKey.keys());

    for (const [base, olds] of stored) {
      const candidates = file.get(base);
      if (!candidates) continue;
      // One id in both readings is the same row, unless neither its day nor its
      // amount fits (`sameEvent`). Where it repeats, as for two
      // equal payments with no id of their own, only equal cells tell which.
      const alone = olds.length === 1 && candidates.length === 1;
      const free = new Set(candidates);
      for (const old of olds) {
        const match = [...free].find(
          (row) => sameCells(old.cells, row.cells) || (alone && sameEvent(old, row))
        );
        if (match) free.delete(match);
        for (const row of old.rows) {
          if (new Decimal(row.quantity).isZero()) continue;
          const standing = match && standsFor(old, row, match, heldByKey);
          if (standing) {
            result.standing.add(standing.externalId);
            // Beside another row of its id, that row's key follows the order of
            // the file, so it may be stored under another one already.
            if (!alone) result.unmatched += 1;
            continue;
          }
          const suffixes = isCharge(row) ? CHARGE_SUFFIXES : AMOUNT_SUFFIXES;
          const now = suffixes
            .map((suffix) => match?.money.get(suffix))
            .find((money) => money !== undefined && !taken.has(money.externalId));
          if (!now) {
            result.unmatched += 1;
            continue;
          }
          taken.add(now.externalId);
          await this.take(userId, row, now, result, tx);
        }
      }
    }
    return result;
  }

  /**
   * A row stored under its key already, by an earlier reading that took it for
   * a transfer, such as shares paid out in a corporate action. The upsert
   * changes its kind and keeps its answer, so the answer goes here.
   */
  private async releaseChangedKinds(
    userId: string,
    held: readonly HeldRow[],
    sent: readonly NewHoldingTransaction[],
    result: PlainCsvAdoption,
    tx: DatabaseTransaction
  ): Promise<void> {
    const kinds = new Map(sent.map((row) => [row.externalId, row.kind]));
    for (const row of held) {
      const kind = kinds.get(row.externalId);
      const decided =
        row.transferReview !== null || row.transferGroupId !== null || row.kindOrigin === 'rule';
      if (!decided || kind === undefined) continue;
      if (!TRANSFER_KINDS.includes(row.kind) || TRANSFER_KINDS.includes(kind)) continue;
      await this.takeBack(userId, row, result, tx);
      await this.ledger.clearTransferDecision(row.id, tx);
    }
  }

  private async takeBack(
    userId: string,
    row: { id: string; externalId: string; inputId: string | null },
    result: PlainCsvAdoption,
    tx: DatabaseTransaction
  ): Promise<void> {
    const taken = await this.reviews.withdrawForNewReading(tx, userId, row);
    result.changedAt.push(...taken.changedAt);
    result.accounts.push(...taken.accounts);
    result.answersTakenBack += taken.answers;
  }

  /**
   * An answer or a link about where the money went stands only while the row is
   * the same movement. One that is a trade's payment now, or another amount,
   * has no such question, so what the answer wrote elsewhere goes with it.
   */
  private async take(
    userId: string,
    row: PlainCsvRow,
    now: NewHoldingTransaction,
    result: PlainCsvAdoption,
    tx: DatabaseTransaction
  ): Promise<void> {
    const sameMovement =
      TRANSFER_KINDS.includes(now.kind) &&
      now.tokenId === row.tokenId &&
      new Decimal(now.quantity).eq(row.quantity);
    if (!sameMovement) await this.takeBack(userId, row, result, tx);
    if (now.holdingId !== row.holdingId) result.holdingIds.push(row.holdingId);
    await this.ledger.adoptPlainCsvRow(row, now, sameMovement, tx);
  }

  private storedRows(
    plain: readonly PlainCsvRow[],
    idFromRaw: (raw: Cells) => string | null
  ): Map<string, StoredRow[]> {
    const byPlace = new Map<string, StoredRow>();
    for (const row of plain) {
      const raw = row.rawPayload;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const cells = raw as Cells;
      const base = idFromRaw(cells);
      if (base === null) continue;
      const key = row.externalId.replace(/:fee$/, '');
      const held = byPlace.get(key);
      if (held) held.rows.push(row);
      else {
        const place = Number(/:(\d+)$/.exec(key)?.[1] ?? 0);
        byPlace.set(key, { place, base, cells, rows: [row] });
      }
    }
    const byBase = new Map<string, StoredRow[]>();
    for (const row of [...byPlace.values()].sort((a, b) => a.place - b.place)) {
      push(byBase, row.base, row);
    }
    return byBase;
  }

  private fileRows(
    entries: ReadonlyArray<{ entry: FeedEntry; row: NewHoldingTransaction }>,
    legs: readonly LedgerRow[],
    idFromRaw: (raw: Cells) => string | null
  ): Map<string, FileRow[]> {
    const byId = new Map<string, FileRow>();
    for (const { entry, row } of entries) {
      const id = row.externalId.replace(OWN_SUFFIX, '');
      const read = byId.get(id) ?? {
        cells: (row.rawPayload ?? {}) as Cells,
        money: new Map(),
        shares: false,
      };
      byId.set(id, read);
      if (entry.asset.typeCode === 'fiat') read.money.set(row.externalId.slice(id.length), row);
      else read.shares = true;
    }
    for (const { row, settles } of legs) {
      if (settles === undefined) continue;
      byId.get(settles)?.money.set(row.externalId.slice(settles.length), row);
    }
    const byBase = new Map<string, FileRow[]>();
    for (const read of byId.values()) {
      const base = idFromRaw(read.cells);
      if (base !== null) push(byBase, base, read);
    }
    return byBase;
  }
}
