import { createHash } from 'node:crypto';

/** How long the state of a user is reused. Only a valid session profits: before one is refused, the user is read again */
const CACHE_MS = 5_000;

/** What decides whether the sessions of a user are still valid */
interface UserState {
    /** The user exists and may log in */
    active: boolean;
    /** Changes with every new password */
    passwordMark: string;
}

/**
 * A mark of the current password of a user, made of the salted hash in `common.password`: every new password gives
 * another one. `@iobroker/webserver` stores it in the sessions, so it must be calculated here in the same way.
 *
 * @param password `common.password` of the user, the salted hash
 */
export function getPasswordMark(password: string | undefined): string {
    return createHash('sha256')
        .update(password || '')
        .digest('hex')
        .substring(0, 16);
}

/**
 * Read the object of a user. Normally the ID is known exactly. A session of an old version can hold the name as it was
 * typed, and an imported user can have an ID with capital letters: such a user must not be taken for a deleted one.
 *
 * @param adapter ioBroker adapter
 * @param id ID of the user in lower case
 */
async function readUser(adapter: ioBroker.Adapter, id: string): Promise<ioBroker.UserObject | null> {
    const obj = await adapter.getForeignObjectAsync(id);
    if (obj) {
        return obj as ioBroker.UserObject;
    }
    const normalize = (userId: string): string =>
        userId.substring('system.user.'.length).replace(/[\s.]/g, '_').toLowerCase();
    const users = await adapter.getForeignObjectsAsync('system.user.*', 'user');
    return Object.values(users || {}).find(user => normalize(user._id) === normalize(id)) || null;
}

/** Checks that the user of a session was not disabled or deleted and did not get a new password since the login */
export class UserSessionCheck {
    static #instances = new WeakMap<object, UserSessionCheck>();

    readonly #adapter: ioBroker.Adapter;
    readonly #cache = new Map<string, { ts: number; state: Promise<UserState> }>();
    /** User and password mark of the sockets that were authenticated with a session */
    readonly #sockets = new WeakMap<object, { user: string; passwordMark: string }>();

    private constructor(adapter: ioBroker.Adapter) {
        this.#adapter = adapter;
    }

    /**
     * The check of an adapter. The sockets and their commands share it.
     *
     * @param adapter ioBroker adapter
     */
    static get(adapter: ioBroker.Adapter): UserSessionCheck {
        let instance = UserSessionCheck.#instances.get(adapter);
        if (!instance) {
            instance = new UserSessionCheck(adapter);
            UserSessionCheck.#instances.set(adapter, instance);
        }
        return instance;
    }

    #read(id: string): Promise<UserState> {
        const now = Date.now();
        for (const [key, entry] of this.#cache) {
            if (now - entry.ts >= CACHE_MS) {
                this.#cache.delete(key);
            }
        }
        const state = readUser(this.#adapter, id).then(obj => ({
            // The same rule as for a password login in js-controller: `admin` cannot be disabled
            active: !!obj?.common && (!!obj.common.enabled || id === 'system.user.admin'),
            passwordMark: getPasswordMark(obj?.common?.password),
        }));
        const entry = { ts: now, state };
        this.#cache.set(id, entry);
        state.catch(() => {
            if (this.#cache.get(id) === entry) {
                this.#cache.delete(id);
            }
        });
        return state;
    }

    /**
     * Check if a session of the user is still valid. Rejects if the database does not answer.
     *
     * @param user name or ID of the user
     * @param passwordMark mark of the password at the login. A session of an older version has none, then only the user
     *   is checked.
     * @returns the current mark of the password, or null if the session is not valid anymore
     */
    async check(user: string, passwordMark?: string): Promise<string | null> {
        const id = `system.user.${user.replace(/^system\.user\./, '').toLowerCase()}`;
        const isValid = (state: UserState): boolean =>
            state.active && (!passwordMark || passwordMark === state.passwordMark);

        const cached = this.#cache.get(id);
        if (cached && Date.now() - cached.ts < CACHE_MS) {
            const state = await cached.state;
            if (isValid(state)) {
                return state.passwordMark;
            }
        }
        const state = await this.#read(id);
        return isValid(state) ? state.passwordMark : null;
    }

    /**
     * Check the session a socket was authenticated with, and remember it for {@link isSocketValid}
     *
     * @param socket Socket instance
     * @param user name or ID of the user
     * @param passwordMark mark of the password at the login
     * @returns false if the session is not valid anymore or cannot be checked
     */
    async authenticate(socket: object, user: string, passwordMark?: string): Promise<boolean> {
        let currentMark: string | null;
        try {
            currentMark = await this.check(user, passwordMark);
        } catch (e) {
            this.#adapter.log.warn(`Cannot read the user "${user}" to check the session: ${e as Error}`);
            return false;
        }
        if (currentMark === null) {
            this.#adapter.log.debug(`Session of "${user}" refused: user disabled or password changed`);
            return false;
        }
        this.#sockets.set(socket, { user, passwordMark: currentMark });
        return true;
    }

    /**
     * Check if the session of an open socket is still valid. If the database does not answer, it stays valid.
     *
     * @param socket Socket instance
     */
    async isSocketValid(socket: object): Promise<boolean> {
        const session = this.#sockets.get(socket);
        if (!session) {
            return true;
        }
        try {
            if ((await this.check(session.user, session.passwordMark)) !== null) {
                return true;
            }
        } catch {
            return true;
        }
        // The socket could have got a new session in the meantime
        if (this.#sockets.get(socket) !== session) {
            return true;
        }
        this.#sockets.delete(socket);
        return false;
    }
}
