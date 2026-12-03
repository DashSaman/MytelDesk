/**
 * POST /api/auth/login of api/routes/auth.controller: the desk password, and the fallback that
 * lets an extension sign in with its own SIP secret (MytelDesk 1.3.0). The security module, the
 * extension source and db-manager are mocked; no database, no AMI.
 */

const SCOPE = { role: 'agent', monitor_modes: ['listen'], allowed_agent_extensions: null, allowed_queue_names: null };

jest.mock('../src/db/db-manager', () => ({
  authenticateUser: jest.fn(),
  isAgentUser: jest.fn(async () => true),
}));
jest.mock('../src/core/security', () => ({
  checkLoginRateLimit: jest.fn(),
  clearLoginFailures: jest.fn(),
  createAccessToken: jest.fn(async () => 'token'),
  getUserScope: jest.fn(async () => SCOPE),
  isAgentUser: jest.fn(async () => true),
  principalMonitorModes: (scope: { monitor_modes: string[] }) => scope.monitor_modes,
  recordLoginFailure: jest.fn(),
  verifyPassword: jest.fn(),
}));
jest.mock('../src/core/panel-auth', () => ({
  PANEL_AUTH_SOURCE: 'panel',
  PANEL_TOKEN_TTL_SECONDS: 900,
  ensurePanelUser: jest.fn(),
  verifyPanelCredential: jest.fn(),
}));
jest.mock('../src/core/extension-auth', () => ({
  ...jest.requireActual('../src/core/extension-auth'),
  ensureExtensionOperator: jest.fn(),
  extensionSignInDisabled: jest.fn(async () => false),
  verifyExtensionSecret: jest.fn(),
}));

import * as dbm from '../src/db/db-manager';
import { checkLoginRateLimit, clearLoginFailures, createAccessToken, recordLoginFailure } from '../src/core/security';
import {
  ensureExtensionOperator,
  extensionSignInDisabled,
  verifyExtensionSecret,
} from '../src/core/extension-auth';
import { AuthController } from '../src/api/routes/auth.controller';

const ctl = new AuthController();
const mocked = (fn: unknown) => fn as jest.Mock;
const IP = '10.0.0.9';
const req = (body: Record<string, unknown>) => ({ body, ip: IP, socket: { remoteAddress: IP }, headers: {} }) as never;
const SECRET = 'Saba@1365';
const DESK = { id: 1, username: 'ann', extension: '100', name: 'Ann', role: 'supervisor' as const };
const OPERATOR = { id: 9, username: '106', name: 'OPG', role: 'agent', extension: '106', is_active: 1 };
const OPERATOR_OUT = {
  id: 9,
  username: '106',
  name: 'OPG',
  role: 'agent',
  extension: '106',
  monitor_modes: ['listen'],
  allowed_agent_extensions: null,
  allowed_queue_names: null,
  is_agent: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  mocked(dbm.authenticateUser).mockResolvedValue(null);
  mocked(ensureExtensionOperator).mockResolvedValue(OPERATOR);
  mocked(verifyExtensionSecret).mockResolvedValue({ extension: '106', name: 'OPG' });
  mocked(extensionSignInDisabled).mockResolvedValue(false);
});

test('the desk password signs the account in, and the extension source is not asked', async () => {
  mocked(dbm.authenticateUser).mockResolvedValue(DESK);
  const out = await ctl.login(req({ login: 'ann', password: 'desk-password' }));
  expect(out).toEqual({
    access_token: 'token',
    token_type: 'bearer',
    user: { id: 1, username: 'ann', name: 'Ann', role: 'supervisor', extension: '100', monitor_modes: ['listen'], allowed_agent_extensions: null, allowed_queue_names: null, is_agent: true },
  });
  expect(createAccessToken).toHaveBeenCalledWith({ id: 1, username: 'ann', role: 'supervisor' });
  expect(verifyExtensionSecret).not.toHaveBeenCalled();
  expect(ensureExtensionOperator).not.toHaveBeenCalled();
  expect(recordLoginFailure).not.toHaveBeenCalled();
});

test('an extension with its SIP secret signs its operator in when the desk has no matching account', async () => {
  const out = await ctl.login(req({ login: ' 106 ', password: SECRET }));
  expect(verifyExtensionSecret).toHaveBeenCalledWith('106', SECRET);
  expect(ensureExtensionOperator).toHaveBeenCalledWith({ extension: '106', name: 'OPG' });
  expect(out).toEqual({ access_token: 'token', token_type: 'bearer', user: OPERATOR_OUT });
  expect(createAccessToken).toHaveBeenCalledWith({ id: 9, username: '106', role: 'agent' });
  expect(clearLoginFailures).toHaveBeenCalledWith(IP);
  expect(clearLoginFailures).toHaveBeenCalledWith(`${IP}|106`);
  expect(recordLoginFailure).not.toHaveBeenCalled();
});

test('a wrong SIP secret: the same 401 as a wrong desk password, and both limiters count the failure', async () => {
  mocked(verifyExtensionSecret).mockResolvedValue(null);
  await expect(ctl.login(req({ login: '106', password: 'wrong' }))).rejects.toMatchObject({ status: 401, message: 'Invalid extension/username or password' });
  expect(ensureExtensionOperator).not.toHaveBeenCalled();
  expect(checkLoginRateLimit).toHaveBeenCalledWith(IP);
  expect(checkLoginRateLimit).toHaveBeenCalledWith(`${IP}|106`);
  expect(recordLoginFailure).toHaveBeenCalledWith(IP);
  expect(recordLoginFailure).toHaveBeenCalledWith(`${IP}|106`);
});

test('a right SIP secret that opens no desk (a wider role, a switched-off operator) is refused the same way', async () => {
  mocked(ensureExtensionOperator).mockResolvedValue(null);
  await expect(ctl.login(req({ login: '106', password: SECRET }))).rejects.toMatchObject({ status: 401 });
  expect(createAccessToken).not.toHaveBeenCalled();
});

test('EXTENSION_SIGNIN off: the SIP secret is not even checked', async () => {
  mocked(extensionSignInDisabled).mockResolvedValue(true);
  await expect(ctl.login(req({ login: '106', password: SECRET }))).rejects.toMatchObject({ status: 401 });
  expect(verifyExtensionSecret).not.toHaveBeenCalled();
});

test('a login that is not an extension number never reaches the extension source', async () => {
  await expect(ctl.login(req({ login: 'ann', password: SECRET }))).rejects.toMatchObject({ status: 401 });
  await expect(ctl.login(req({ login: '106w', password: SECRET }))).rejects.toMatchObject({ status: 401 });
  expect(verifyExtensionSecret).not.toHaveBeenCalled();
  expect(checkLoginRateLimit).not.toHaveBeenCalledWith(`${IP}|ann`);
});

test('an empty login or password is a 400 before anything is asked', async () => {
  for (const body of [{ login: '', password: SECRET }, { login: '106', password: '' }]) {
    await expect(ctl.login(req(body))).rejects.toMatchObject({ status: 400, message: 'Login and password required' });
  }
  expect(dbm.authenticateUser).not.toHaveBeenCalled();
  expect(verifyExtensionSecret).not.toHaveBeenCalled();
});
