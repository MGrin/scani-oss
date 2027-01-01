import { expect, test } from 'bun:test';
import { isIsin } from '../../../src/core/utils/isin';

test.each(['US0378331005', 'GB00BP6MXD84', 'IE00B4L5Y983', 'JE00B1VS3770', 'US02079K3059'])(
  '%s is an ISIN',
  (isin) => expect(isIsin(isin)).toBe(true)
);

test.each([
  ['a wrong check digit', 'US0378331006'],
  ['two digits swapped', 'US0378313005'],
  ['a ticker', 'AAPL'],
  ['lower case', 'us0378331005'],
  ['too long', 'US03783310055'],
])('%s is not an ISIN', (_, code) => expect(isIsin(code)).toBe(false));
