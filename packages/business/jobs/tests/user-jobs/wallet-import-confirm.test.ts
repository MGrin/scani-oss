import { describe, expect, test } from 'bun:test';
import { WALLET_IMPORT_CONFIRM } from '../../src/user-jobs/wallet-import-confirm';

const data = {
  userId: 'u1',
  requestId: 'r1',
  pickerJobId: 'wallet-import_u1_r1',
  kept: [{ institutionId: 'eth', externalId: '0xabc' }],
  label: 'Savings',
};

describe('WALLET_IMPORT_CONFIRM descriptor', () => {
  test('one id per review and person, whatever the request or the picked rows', () => {
    const id = WALLET_IMPORT_CONFIRM.computeJobId(data);
    expect(WALLET_IMPORT_CONFIRM.computeJobId({ ...data, requestId: 'r2', kept: [] })).toBe(id);
    expect(WALLET_IMPORT_CONFIRM.computeJobId({ ...data, userId: 'u2' })).not.toBe(id);
    expect(WALLET_IMPORT_CONFIRM.computeJobId({ ...data, pickerJobId: 'other' })).not.toBe(id);
  });

  test('the summary counts the picked rows and does not name them', () => {
    expect(WALLET_IMPORT_CONFIRM.summarizePayload(data)).toEqual({ label: 'Savings', holdings: 1 });
  });
});
