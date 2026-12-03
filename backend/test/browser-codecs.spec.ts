/**
 * The codec list of an endpoint the Desk makes ready for a browser (1.3.0): the keyword rows behind
 * the write for a converted endpoint (issabelWebrtcOnKeywords, the pure list db-manager's
 * writeExtensionWebrtc writes -- the write itself, at the pool, is test/db-manager.spec.ts), and
 * what the browser sidecar is rendered with. An endpoint that is a WebSocket endpoint already is
 * not touched, so it has no rows here. Pool boundary: no database, no AMI.
 */
jest.mock('../src/services/sip-push', () => ({ amiAction: jest.fn() }));

import * as pbx from '../src/db/manager/pbx';
import * as sidecar from '../src/services/webrtc-sidecar';
import { setLogLevel } from '../src/core/logger';

const mocked = (fn: unknown) => fn as jest.Mock;

beforeAll(() => setLogLevel('CRITICAL'));
beforeEach(() => {
  jest.clearAllMocks();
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
