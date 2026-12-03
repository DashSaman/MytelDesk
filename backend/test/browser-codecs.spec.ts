/**
 * The codec list of an endpoint a browser registers on (1.3.0): what db-manager writes into the
 * PBX for it, and what the browser sidecar is rendered with. Pool boundary: no database, no AMI.
 */
jest.mock('../src/db/pool', () => ({
  ...jest.requireActual('../src/db/pool'),
  execute: jest.fn(),
  query: jest.fn(),
  queryOne: jest.fn(),
  withTransaction: jest.fn(),
}));
jest.mock('../src/services/sip-push', () => ({ amiAction: jest.fn() }));

import * as pool from '../src/db/pool';
import * as pbx from '../src/db/manager/pbx';
import * as sidecar from '../src/services/webrtc-sidecar';
import { setLogLevel } from '../src/core/logger';

const mocked = (fn: unknown) => fn as jest.Mock;

beforeAll(() => setLogLevel('CRITICAL'));
beforeEach(() => {
  jest.clearAllMocks();
  mocked(pool.execute).mockResolvedValue({ affectedRows: 1 });
  // The list verified before 1.3.0: every test starts from it.
  sidecar.setSidecarCodecs(['ulaw', 'alaw', 'g722', 'opus']);
});

describe('issabelWebrtcOnKeywords: the allow row', () => {
  const row = (opts: Parameters<typeof pbx.issabelWebrtcOnKeywords>[0]) => pbx.issabelWebrtcOnKeywords(opts).find(([keyword]) => keyword === 'allow');

  test('no allow row without the codec fix; the default list with it; the given list when there is one', () => {
    expect(row({ certificate: true, fixCodecs: false })).toBeUndefined();
    expect(row({ certificate: true, fixCodecs: true })).toEqual(['allow', 'ulaw,alaw,g722,opus']);
    expect(row({ certificate: true, fixCodecs: true, codecs: 'opus,g722,ulaw,alaw' })).toEqual(['allow', 'opus,g722,ulaw,alaw']);
    // A blank list is the default one, never an endpoint without codecs.
    expect(row({ certificate: true, fixCodecs: true, codecs: '  ' })).toEqual(['allow', 'ulaw,alaw,g722,opus']);
  });

  test('the media rows are the same whatever the codecs', () => {
    const base = pbx.issabelWebrtcOnKeywords({ certificate: false, fixCodecs: false });
    const wide = pbx.issabelWebrtcOnKeywords({ certificate: false, fixCodecs: true, codecs: 'opus,ulaw' });
    expect(wide).toEqual([...base, ['allow', 'opus,ulaw']]);
  });
});

describe('setExtensionCodecsInPbx', () => {
  test("writes the extension's allow row as one list, in the order given", async () => {
    expect(await pbx.setExtensionCodecsInPbx('100', 'opus,ulaw,alaw,gsm')).toBe(true);
    expect(mocked(pool.execute)).toHaveBeenCalledWith(
      'INSERT INTO sip (id, keyword, data, flags) VALUES (?, ?, ?, 0) ON DUPLICATE KEY UPDATE data = VALUES(data)',
      ['100', 'allow', 'opus,ulaw,alaw,gsm'],
      'pbx',
    );
  });

  test('an empty list is refused: it would leave the endpoint without a codec', async () => {
    expect(await pbx.setExtensionCodecsInPbx('100', '')).toBe(false);
    expect(await pbx.setExtensionCodecsInPbx('100', '   ')).toBe(false);
    expect(pool.execute).not.toHaveBeenCalled();
  });

  test('a failed write is false, and says nothing else', async () => {
    mocked(pool.execute).mockRejectedValue(new Error('denied'));
    expect(await pbx.setExtensionCodecsInPbx('100', 'opus')).toBe(false);
  });
});

describe('the codecs of the browser sidecar', () => {
  const group = { extension: '100', secret: 'S3cret', calleridName: 'Ann', context: 'from-internal', mailboxes: '100@device' };

  test('rendered with the list the readiness answer set, wideband first', () => {
    sidecar.setSidecarCodecs(['opus', 'g722', 'ulaw', 'alaw']);
    expect(sidecar.sidecarCodecList()).toBe('opus,g722,ulaw,alaw');
    expect(sidecar.renderSidecarGroup(group)).toContain('allow=opus,g722,ulaw,alaw\n');
  });

  test('names only, lowercase, as Asterisk writes them; anything else keeps the list as it is', () => {
    sidecar.setSidecarCodecs([' Opus ', 'G722', 'ulaw', 'alaw']);
    expect(sidecar.sidecarCodecList()).toBe('opus,g722,ulaw,alaw');
    sidecar.setSidecarCodecs(['opus\nallow=all', '', 'x;y']);
    expect(sidecar.sidecarCodecList()).toBe('opus,g722,ulaw,alaw');
    sidecar.setSidecarCodecs([]);
    expect(sidecar.sidecarCodecList()).toBe('opus,g722,ulaw,alaw');
  });
});
