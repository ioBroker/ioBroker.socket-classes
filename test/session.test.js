const { deepStrictEqual, ok, strictEqual } = require('assert');
const { SocketCommon, SocketCommands, SocketCommandsAdmin } = require('../build/index');

/** Transport like the iobroker ws server: unauthenticated clients are not disconnected */
class WsSocketCommon extends SocketCommon {
    __getIsNoDisconnect() {
        return true;
    }
}

function createAdapter() {
    return {
        name: 'test',
        log: { silly: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        // the user of the session is checked too
        getForeignObjectAsync: id => Promise.resolve({ _id: id, type: 'user', common: { enabled: true } }),
    };
}

/** Socket the way the ws transport hands it over, authenticated with an OAuth2 access token */
function createTokenSocket(sessionExpiresAt) {
    const emitted = [];
    const socket = {
        id: 'socket1',
        _acl: { user: 'system.user.admin' },
        _sessionExpiresAt: sessionExpiresAt,
        conn: { request: { query: {}, headers: { cookie: 'access_token=old' } } },
        emit: name => emitted.push(name),
    };
    return { socket, emitted };
}

describe('socketCommon __updateSession', () => {
    it('serves a socket with a valid token without asking for anything', () => {
        const common = new WsSocketCommon({ auth: true }, createAdapter());
        const { socket, emitted } = createTokenSocket(Date.now() + 60_000);

        strictEqual(common.__updateSession(socket), true);
        strictEqual(emitted.length, 0);
    });

    it('keeps serving a socket during the grace period after the token expired and asks once for a refresh', () => {
        const common = new WsSocketCommon({ auth: true }, createAdapter());
        const { socket, emitted } = createTokenSocket(Date.now() - 1_000);

        // before the fix the first event after the expiration cut the socket off
        strictEqual(common.__updateSession(socket), true, 'must still execute the command');
        strictEqual(
            emitted.filter(name => name === SocketCommon.COMMAND_RE_AUTHENTICATE).length,
            1,
            'must ask the client to refresh the token',
        );

        strictEqual(common.__updateSession(socket), true);
        strictEqual(emitted.length, 1, 'must not ask again within the interval');
    });

    it('cuts a socket off when the grace period is over', () => {
        const common = new WsSocketCommon({ auth: true }, createAdapter());
        const { socket, emitted } = createTokenSocket(Date.now() - SocketCommon.SESSION_GRACE_MS - 1_000);

        strictEqual(common.__updateSession(socket), false);
        ok(emitted.includes(SocketCommon.COMMAND_RE_AUTHENTICATE));
    });
});

describe('socketCommands applyCommands', () => {
    function createCommands(tokens, sessionValid) {
        const adapter = createAdapter();
        adapter.getSession = (id, cb) => cb(tokens[id] || null);
        return new SocketCommands(adapter, () => sessionValid);
    }

    function attach(commands, socket) {
        const handlers = {};
        socket.on = (name, cb) => (handlers[name] = cb);
        commands.applyCommands(socket);
        return handlers;
    }

    it('accepts a new access token although the session has expired, and blocks other commands', async () => {
        const commands = createCommands({ 'a:new': { user: 'admin', aExp: Date.now() + 3_600_000 } }, false);
        const { socket } = createTokenSocket(Date.now() - 1_000);
        const handlers = attach(commands, socket);

        let versionCalled = false;
        handlers.getVersion(() => (versionCalled = true));
        strictEqual(versionCalled, false, 'an ordinary command must not run on an expired session');

        const answer = await new Promise(resolve =>
            handlers.updateTokenExpiration('new', (err, success) => resolve({ err, success })),
        );
        strictEqual(answer.success, true, 'the new token must be accepted');
        ok(socket._sessionExpiresAt > Date.now(), 'the session must be valid again');
        strictEqual(socket.conn.request.headers.cookie, 'access_token=new');
    });

    it('rejects an access token of another user', () => {
        const commands = createCommands({ 'a:other': { user: 'guest', aExp: Date.now() + 3_600_000 } }, true);
        const { socket } = createTokenSocket(Date.now() + 1_000);
        const before = socket._sessionExpiresAt;
        const handlers = attach(commands, socket);

        let answer;
        handlers.updateTokenExpiration('other', (err, success) => (answer = { err, success }));
        strictEqual(answer.success, false);
        strictEqual(socket._sessionExpiresAt, before, 'the session must not be prolonged');
    });
});

describe('socket without a login', () => {
    /** Socket that the ws transport keeps open although its access token was not accepted */
    function attach(user = '') {
        const logs = [];
        const adapter = createAdapter();
        for (const level of ['debug', 'info', 'warn', 'error']) {
            adapter.log[level] = text => logs.push([level, text]);
        }
        adapter.config = { thresholdValue: 200 };
        adapter.namespace = 'admin.0';
        adapter.sessions = [];
        adapter.getSession = (_id, cb) => setImmediate(() => adapter.sessions.push(cb(null)));
        adapter.getForeignObject = () => {
            throw new Error('must not be read');
        };
        const commands = new SocketCommandsAdmin(adapter, () => true, undefined, {});
        const { socket, emitted } = createTokenSocket();
        socket._secure = true;
        socket._acl = { user, groups: [] };
        const handlers = {};
        socket.on = (name, cb) => (handlers[name] = cb);
        commands.applyCommands(socket);
        return { handlers, emitted, logs, commands, adapter, socket };
    }

    it('writes nothing into the log', () => {
        const { handlers, logs, emitted } = attach();
        handlers.log('<b>text</b>', 'error');
        handlers.error('<b>text</b>');
        ok(!logs.some(([, text]) => text.includes('<b>')));
        deepStrictEqual(emitted, ['permissionError', 'permissionError']);
    });

    it('gets every command refused that is not needed for the login', () => {
        const { handlers } = attach();
        const refused = Object.keys(handlers).filter(command => {
            let answer;
            if (SocketCommands.COMMANDS_WITHOUT_LOGIN.includes(command)) {
                return false;
            }
            handlers[command](result => (answer = result));
            deepStrictEqual(
                answer,
                command === 'sendToHost' ? { error: 'permissionError' } : 'permissionError',
                command,
            );
            return true;
        });
        for (const command of ['encrypt', 'decrypt', 'getState', 'sendTo', 'cmdExec', 'getRatings', 'subscribe']) {
            ok(refused.includes(command), command);
        }
    });

    it('is asked nothing else when it can log in', () => {
        const { handlers } = attach();
        let version;
        handlers.getVersion((_error, value, name) => (version = name));
        strictEqual(version, 'test');
    });

    it('cannot end the adapter with missing arguments', async () => {
        for (const user of ['', 'system.user.guest']) {
            const { handlers, adapter, commands, socket } = attach(user);
            for (const command of Object.keys(handlers)) {
                handlers[command]();
                handlers[command](null, null, null, null, 'no callback');
            }
            handlers.updateTokenExpiration('unknown');
            handlers.updateTokenExpiration('unknown', 'no callback');
            await new Promise(resolve => setTimeout(resolve, 20));
            await Promise.all(adapter.sessions);
            strictEqual(typeof socket._authPending, 'undefined');
            commands.destroy();
        }
    });

    it('writes an error without a text', () => {
        const { handlers, logs } = attach('system.user.admin');
        handlers.error();
        ok(logs.some(([level, text]) => level === 'error' && text === 'Socket error: undefined'));
    });
});
