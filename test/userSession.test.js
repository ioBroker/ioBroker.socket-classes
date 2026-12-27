const { deepStrictEqual, strictEqual } = require('node:assert');
const { SocketCommon } = require('../build/index');
const { UserSessionCheck, getPasswordMark } = require('../build/lib/userSession');

const MAX = 'system.user.max';

class WsSocketCommon extends SocketCommon {
    __getIsNoDisconnect() {
        return true;
    }
    __initAuthentication() {}
    __getClientAddress() {
        return { address: '127.0.0.1' };
    }
    __getSessionID() {
        return null;
    }
}

class FakeServer {
    constructor() {
        this.ioBroker = true;
        this.handlers = {};
        this.sockets = { sockets: [], emit: () => {} };
        FakeServer.last = this;
    }
    on(name, cb) {
        this.handlers[name] = cb;
    }
    close() {}
}

function createAdapter() {
    const adapter = {
        namespace: 'test.0',
        warnings: [],
        dbError: false,
        objects: { [MAX]: { _id: MAX, common: { enabled: true, password: 'hash-1' } } },
        sessions: {
            'a:tok': { user: 'max', aExp: Date.now() + 3_600_000, passwordMark: getPasswordMark('hash-1') },
            'a:old': { user: 'max', aExp: Date.now() + 3_600_000 },
        },
        log: { silly: () => {}, debug: () => {}, info: () => {}, warn: m => adapter.warnings.push(m), error: () => {} },
        getForeignObjectAsync: async id => {
            if (adapter.dbError) {
                throw new Error('DB closed');
            }
            return adapter.objects[id] ? structuredClone(adapter.objects[id]) : null;
        },
        getForeignObjectsAsync: async () => adapter.objects,
        getSession: (id, cb) => cb(adapter.sessions[id]),
        checkPassword: (_user, pass, cb) => cb(pass === 'right', MAX),
        calculatePermissions: (user, _permissions, cb) => cb({ user }),
        setState: () => Promise.resolve(),
        subscribeForeignObjectsAsync: () => Promise.resolve(),
    };
    return adapter;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('sockets of changed users', function () {
    this.timeout(10_000);
    const interval = SocketCommon.USER_CHECK_INTERVAL_MS;
    const now = Date.now;
    let adapter;
    let common;

    beforeEach(() => {
        SocketCommon.USER_CHECK_INTERVAL_MS = 20;
        adapter = createAdapter();
        common = new WsSocketCommon({ auth: true, noInfoConnected: true }, adapter);
        common.start({}, FakeServer, { store: {} });
    });

    afterEach(() => {
        Date.now = now;
        common.close();
        SocketCommon.USER_CHECK_INTERVAL_MS = interval;
    });

    /** Connect a client; the answer to its commands tells if it still has access */
    async function connect(query) {
        const emitted = [];
        const handlers = {};
        const socket = {
            id: `socket${Math.random()}`,
            query,
            conn: { request: { query, headers: {} } },
            connection: { remoteAddress: '127.0.0.1' },
            emit: name => emitted.push(name),
            on: (name, cb) => (handlers[name] = cb),
            close: () => (socket.closed = true),
        };
        common._initSocket(socket, () => {});
        FakeServer.last.sockets.sockets.push(socket);
        await wait(10);
        return { socket, emitted, handlers };
    }

    /** Let the cache of the users expire without waiting for it */
    function skipCache() {
        const shift = Date.now() - now() + 6_000;
        Date.now = () => now() + shift;
    }

    it('calculates the mark that webserver calculates', () =>
        strictEqual(getPasswordMark('hash-1'), '73a370509b33f7d6'));

    it('connects an unchanged user and keeps the socket', async () => {
        const { socket, emitted } = await connect({ token: 'tok' });
        strictEqual(socket._acl.user, MAX);
        skipCache();
        await wait(60);
        strictEqual(common.__updateSession(socket), true);
        strictEqual(emitted.includes('reauthenticate'), false);
        deepStrictEqual(adapter.warnings, []);
    });

    for (const [name, change] of [
        ['disabled', () => (adapter.objects[MAX].common.enabled = false)],
        ['deleted', () => delete adapter.objects[MAX]],
        ['given a new password', () => (adapter.objects[MAX].common.password = 'hash-2')],
    ]) {
        it(`does not connect a user that was ${name}`, async () => {
            change();
            const { socket, emitted } = await connect({ token: 'tok' });
            strictEqual(socket._acl.user, '');
            strictEqual(emitted.includes('reauthenticate'), true);
        });

        for (const [login, query] of [
            ['token', { token: 'tok' }],
            ['token of an older version', { token: 'old' }],
            ['password', { user: 'max', pass: 'right' }],
        ]) {
            it(`ends the open socket (${login}) of a user that was ${name}`, async () => {
                const { socket, emitted } = await connect(query);
                strictEqual(socket._acl.user, MAX);
                change();
                skipCache();
                await wait(60);
                strictEqual(common.__updateSession(socket), false);
                strictEqual(emitted.includes('reauthenticate'), true);
                strictEqual(adapter.warnings.length, 1, `reported once: ${adapter.warnings.join('\n')}`);

                // and closes it if no new token arrives
                const shift = Date.now() - now() + SocketCommon.EXPIRED_SESSION_CLOSE_MS;
                Date.now = () => now() + shift;
                strictEqual(common.__updateSession(socket), false);
                await wait(5);
                strictEqual(socket.closed, true);
            });
        }
    }

    it('goes on with a new token after the new password, but not with the old one', async () => {
        const { socket, handlers } = await connect({ token: 'tok' });
        adapter.objects[MAX].common.password = 'hash-2';
        skipCache();
        await wait(60);
        const announce = token =>
            new Promise(resolve => handlers.updateTokenExpiration(token, (_err, success) => resolve(success)));

        strictEqual(await announce('tok'), false);
        strictEqual(common.__updateSession(socket), false);

        adapter.sessions['a:new'] = {
            user: 'max',
            aExp: Date.now() + 3_600_000,
            passwordMark: getPasswordMark('hash-2'),
        };
        strictEqual(await announce('new'), true);
        skipCache();
        await wait(60);
        strictEqual(common.__updateSession(socket), true);
    });

    it('keeps the open sockets while the database does not answer', async () => {
        const { socket } = await connect({ token: 'tok' });
        adapter.dbError = true;
        skipCache();
        await wait(60);
        strictEqual(common.__updateSession(socket), true);
        strictEqual((await connect({ token: 'tok' })).socket._acl.user, '');
    });

    it('never disables admin', async () => {
        adapter.objects['system.user.admin'] = { _id: 'system.user.admin', common: { enabled: false, password: 'x' } };
        strictEqual(typeof (await UserSessionCheck.get(adapter).check('admin')), 'string');
        strictEqual(await UserSessionCheck.get(adapter).check('admin', 'other'), null);
    });
});
