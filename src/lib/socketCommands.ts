import { commonTools } from '@iobroker/adapter-core'; // Get common adapter utils
import type { AxiosError, AxiosResponse } from 'axios';
import type { Socket as WebSocketClient, SocketACL } from '@iobroker/ws-server';

import { UserSessionCheck } from './userSession';
import {
    type CallOptions,
    type PermissionCommands,
    type SocketSubscribeTypes,
    type SocketOperation,
    type SocketCallback,
    type InternalStorageToken,
} from '../types';

/**
 * The events that are waiting for the database to say whether their socket may see them.
 *
 * Kept per connection and per event, and only ever the **latest** one: while the first event of an id
 * waits for its answer, a newer value of the same state would otherwise overtake it and the client
 * would end up with the older one. What is kept is how to deliver it - the event goes through
 * `publish`/`publishFile` again, so a subscription that was given up in the meantime still counts. It
 * lives in a `WeakMap`, so a connection that goes away takes its waiting events with it.
 */
const pendingEvents = new WeakMap<WebSocketClient, Map<string, () => void>>();

/** What an event is about, as `mayRead` of the controller wants to hear it */
interface ReadQuestion {
    /** the object itself, the value of a state, or a file of an adapter */
    type: 'object' | 'state' | 'file';
    /** the object, the state, or the adapter the file belongs to */
    id: string;
    /** the file inside `id`, for `type: 'file'` */
    fileName?: string;
}

/** What `mayRead` looks like - the controllers that are too old to have it are served without it */
interface AdapterWithMayRead {
    mayRead?: (options: ReadQuestion & { user: `system.user.${string}` }) => Promise<boolean>;
}

/**
 * The options of an outbound message, as far as this package needs them.
 *
 * `timeout` has always been there. `user` is read by js-controller 7.2.5 and newer and silently
 * ignored by older ones, and it is not in the older `@iobroker/types` this package builds against -
 * hence the own declaration.
 */
interface MessageSendOptions {
    /** Reject/err-callback if no answer arrives in time (single targets only) */
    timeout?: number;
    /** The user the message is sent on behalf of */
    user?: `system.user.${string}`;
}

export const COMMANDS_PERMISSIONS: Record<
    PermissionCommands,
    { type: 'object' | 'state' | 'users' | 'other' | 'file' | ''; operation: SocketOperation }
> = {
    getObject: { type: 'object', operation: 'read' },
    getObjects: { type: 'object', operation: 'list' },
    getObjectView: { type: 'object', operation: 'list' },
    setObject: { type: 'object', operation: 'write' },
    requireLog: { type: 'object', operation: 'write' }, // just mapping to some command
    delObject: { type: 'object', operation: 'delete' },
    extendObject: { type: 'object', operation: 'write' },
    getHostByIp: { type: 'object', operation: 'list' },
    subscribeObjects: { type: 'object', operation: 'read' },
    unsubscribeObjects: { type: 'object', operation: 'read' },

    getStates: { type: 'state', operation: 'list' },
    getState: { type: 'state', operation: 'read' },
    setState: { type: 'state', operation: 'write' },
    delState: { type: 'state', operation: 'delete' },
    createState: { type: 'state', operation: 'create' },
    subscribe: { type: 'state', operation: 'read' },
    unsubscribe: { type: 'state', operation: 'read' },
    getStateHistory: { type: 'state', operation: 'read' },
    getVersion: { type: '', operation: '' },
    getAdapterName: { type: '', operation: '' },

    addUser: { type: 'users', operation: 'create' },
    delUser: { type: 'users', operation: 'delete' },
    addGroup: { type: 'users', operation: 'create' },
    delGroup: { type: 'users', operation: 'delete' },
    changePassword: { type: 'users', operation: 'write' },

    httpGet: { type: 'other', operation: 'http' },
    cmdExec: { type: 'other', operation: 'execute' },
    sendTo: { type: 'other', operation: 'sendto' },
    sendToHost: { type: 'other', operation: 'sendto' },
    clientSubscribe: { type: 'other', operation: 'sendto' },
    clientUnsubscribe: { type: 'other', operation: 'sendto' },
    readLogs: { type: 'other', operation: 'execute' },
    eventsThreshold: { type: 'other', operation: 'execute' },

    readDir: { type: 'file', operation: 'list' },
    createFile: { type: 'file', operation: 'create' },
    writeFile: { type: 'file', operation: 'write' },
    readFile: { type: 'file', operation: 'read' },
    fileExists: { type: 'file', operation: 'read' },
    deleteFile: { type: 'file', operation: 'delete' },
    readFile64: { type: 'file', operation: 'read' },
    writeFile64: { type: 'file', operation: 'write' },
    unlink: { type: 'file', operation: 'delete' },
    rename: { type: 'file', operation: 'write' },
    mkdir: { type: 'file', operation: 'write' },
    chmodFile: { type: 'file', operation: 'write' },
    chownFile: { type: 'file', operation: 'write' },
    subscribeFiles: { type: 'file', operation: 'read' },
    unsubscribeFiles: { type: 'file', operation: 'read' },

    authEnabled: { type: '', operation: '' },
    disconnect: { type: '', operation: '' },
    listPermissions: { type: '', operation: '' },
    // everybody may know his own rights - a GUI needs them to show what the user may not do
    getUserPermissions: { type: '', operation: '' },
};

/**
 * Host commands that need only `other.sendto`: they read what the tabs of admin show, or concern messages to the user.
 *
 * Every other command - also one that js-controller gets in the future - needs `other.execute` like `cmdExec`.
 */
const HOST_COMMANDS_WITH_SENDTO = new Set<string>([
    'getRepository',
    'getRepositoryCompact',
    'getInstalled',
    'getInstalledAdapter',
    'getAdapterUsage',
    'getStateUsages',
    'getVersion',
    'getHostInfo',
    'getHostInfoShort',
    'getInterfaces',
    'getLogs',
    'searchLogs',
    'getLogFiles',
    'checkFeatureSupported',
    'checkDocker',
    'addNotification',
    'clearNotifications',
    'getNotifications',
    'sendToSentry',
]);

const pattern2RegEx = commonTools.pattern2RegEx;
let axiosGet: any = null;
let zipFiles: any = null;

export type AdapterRating = {
    rating: { r: number; c: number };
    [version: string]: { r: number; c: number };
};
export type Ratings = { [adapterName: string]: AdapterRating } & { uuid: string };

export type SupportedFeature =
    | 'ALIAS'
    | 'ALIAS_SEPARATE_READ_WRITE_ID'
    | 'ADAPTER_GETPORT_BIND'
    | 'ADAPTER_DEL_OBJECT_RECURSIVE'
    | 'ADAPTER_SET_OBJECT_SETS_DEFAULT_VALUE'
    | 'ADAPTER_AUTO_DECRYPT_NATIVE'
    | 'PLUGINS'
    | 'CONTROLLER_NPM_AUTO_REBUILD'
    | 'CONTROLLER_READWRITE_BASE_SETTINGS'
    | 'CONTROLLER_MULTI_REPO'
    | 'CONTROLLER_LICENSE_MANAGER'
    | 'CONTROLLER_OS_PACKAGE_UPGRADE'
    | 'DEL_INSTANCE_CUSTOM'
    | 'CUSTOM_FULL_VIEW'
    | 'ADAPTER_GET_OBJECTS_BY_ARRAY'
    | 'CONTROLLER_UI_UPGRADE'
    | 'ADAPTER_WEBSERVER_UPGRADE'
    | 'INSTANCE_MESSAGES'
    | 'PARTIAL_OBJECT_TREE'
    /** The command `getObjectsCount` counts the objects instead of the client reading them all */
    | 'OBJECTS_COUNT'
    /** The command `getReducedRepository` delivers the repository without what the GUI does not show */
    | 'REDUCED_REPOSITORY';

export interface SocketDataContext {
    language?: ioBroker.Languages;
    ratings: Ratings | null;
    ratingTimeout: NodeJS.Timeout | null;
}

/**
 * The messages a logged-in user may send without the permission `other.sendto`.
 *
 * That permission opens every command of every instance, which is too much for a user who may only look. But the
 * pages of such a user need these two answers, and without them they stay empty:
 * - `checkLicense` to vis: only says yes or no, widgets with a license ask it before they show anything
 * - `dm:loadItems` to devices: the list of devices of its widgets, it reads no message
 *
 * A rule names the instances and what the message may be, so that nothing else comes through with the command:
 * what an adapter does with a command it does not know is its own business.
 */
const MESSAGES_WITHOUT_PERMISSION = new Map<string, { instance: RegExp; message: (message: unknown) => boolean }>([
    [
        'checkLicense',
        {
            instance: /^vis(-2)?\.\d+$/,
            message: message => typeof message === 'string' && /^[a-z0-9_-]+$/i.test(message),
        },
    ],
    ['dm:loadItems', { instance: /^devices\.\d+$/, message: message => message === undefined || message === null }],
]);

/**
 * Whether this message needs no permission, see `MESSAGES_WITHOUT_PERMISSION`.
 *
 * A socket that still waits for its access token has an empty user: it is nobody yet, and gets nothing.
 *
 * @param socket the socket the command came in on
 * @param adapterInstance the instance the message is for
 * @param command the command of the message
 * @param message the message
 */
function isMessageWithoutPermission(
    socket: WebSocketClient,
    adapterInstance: unknown,
    command: unknown,
    message: unknown,
): boolean {
    const rule = MESSAGES_WITHOUT_PERMISSION.get(command as string);
    return (
        !!rule &&
        !!socket._acl?.user &&
        typeof adapterInstance === 'string' &&
        rule.instance.test(adapterInstance) &&
        rule.message(message)
    );
}

export class SocketCommands {
    static ERROR_PERMISSION = 'permissionError';
    /** Commands that must be executed even when the access token of the socket has expired */
    static COMMANDS_WITHOUT_SESSION_CHECK: string[] = ['updateTokenExpiration'];
    /** Commands of a socket that still has to bring an access token, i.e. of somebody who is not logged in */
    static COMMANDS_WITHOUT_LOGIN: string[] = [
        'authenticate',
        'updateTokenExpiration',
        'authEnabled',
        'logout',
        'getVersion',
        'getAdapterName',
        'checkFeatureSupported',
        'listPermissions',
        'getUserPermissions',
    ];
    static COMMANDS_PERMISSIONS: Record<
        string,
        { type: 'object' | 'state' | 'users' | 'other' | 'file' | ''; operation: SocketOperation }
    > = COMMANDS_PERMISSIONS;

    protected adapter: ioBroker.Adapter;

    protected context: SocketDataContext;

    protected commands: Record<string, (socket: WebSocketClient, ...args: any[]) => void> = {};

    protected subscribes: Record<string, Record<string, number>> = {};

    #logEnabled: boolean = false;

    readonly #clientSubscribes: Record<string, Record<string, string[]>> = {};

    /**
     * What each user may read, by object id. Filled while the events flow, emptied where an object -
     * or the rights themselves - change. Per user, because every browser tab of one person would
     * otherwise ask the same question again.
     */
    readonly #readable = new Map<string, Map<string, boolean>>();

    /** Questions that are with the database right now, so the same id is asked only once at a time */
    readonly #deciding = new Map<string, ((allowed: boolean) => void)[]>();

    /**
     * Counts how often the decisions were thrown away. An answer that was asked for before the last
     * change arrives too late to be trusted and is dropped instead of being remembered.
     */
    #readableGeneration = 0;

    /** Whether this instance watches the objects for the sake of its own decisions - see `#rememberDecision` */
    #watchingObjects = false;

    readonly #updateSession: (socket: WebSocketClient) => boolean;

    public adapterName: string | undefined;

    protected _sendToHost:
        | ((
              id: string,
              command: string,
              data: any,
              callback: (result: { error?: string; result?: any }) => void,
          ) => void)
        | null;

    public states: Record<string, ioBroker.State> | undefined;

    /**
     * Finish the authentication of a socket with an access token the client announced.
     * Set by `SocketCommon`, which is the only one that knows how to calculate the ACL of a user.
     */
    authenticateSocket:
        | ((socket: WebSocketClient, user: string, expiresAt: number, callback: (success: boolean) => void) => void)
        | null = null;

    constructor(
        adapter: ioBroker.Adapter,
        updateSession?: (socket: WebSocketClient) => boolean,
        context?: SocketDataContext,
    ) {
        this.adapter = adapter;

        this.#updateSession = updateSession || (() => true);
        this.context = context || {
            language: 'en',
            ratings: null,
            ratingTimeout: null,
        };

        // Do not initialize the context.language by admin, as admin could change the language
        if (adapter.name !== 'admin' && !context?.language && adapter?.getForeignObjectAsync) {
            void adapter.getForeignObjectAsync('system.config').then(obj => {
                if (obj?.common?.language) {
                    this.context.language = obj.common.language;
                }
            });
        }

        this._sendToHost = null;

        this.#initCommands();
    }

    /**
     * Rename file or folder
     *
     * @param adapter Object ID
     * @param oldName Old file name
     * @param newName New file name
     * @param options options { user?: string; }
     */
    async #rename(adapter: string, oldName: string, newName: string, options?: CallOptions): Promise<void> {
        // read if it is a file or folder
        try {
            if (oldName.endsWith('/')) {
                oldName = oldName.substring(0, oldName.length - 1);
            }

            if (newName.endsWith('/')) {
                newName = newName.substring(0, newName.length - 1);
            }

            const files = await this.adapter.readDirAsync(adapter, oldName, options);
            if (files?.length) {
                for (let f = 0; f < files.length; f++) {
                    await this.#rename(adapter, `${oldName}/${files[f].file}`, `${newName}/${files[f].file}`, options);
                }
            }
        } catch (error) {
            if (error.message !== 'Not exists') {
                throw error;
            }
            // else ignore, because it is a file and not a folder
        }

        try {
            await this.adapter.renameAsync(adapter, oldName, newName, options);
        } catch (error) {
            if (error.message !== 'Not exists') {
                throw error;
            }
            // else ignore, because the folder cannot be deleted
        }
    }

    /**
     * Delete file or folder
     *
     * @param adapter Object ID
     * @param name File name
     * @param options options { user?: string; }
     */
    async #unlink(adapter: string, name: string, options?: CallOptions): Promise<void> {
        // read if it is a file or folder
        try {
            // remove trailing '/'
            if (name.endsWith('/')) {
                name = name.substring(0, name.length - 1);
            }
            const files = await this.adapter.readDirAsync(adapter, name, options);
            if (files?.length) {
                for (let f = 0; f < files.length; f++) {
                    await this.#unlink(adapter, `${name}/${files[f].file}`, options);
                }
            }
        } catch (error) {
            // ignore, because it is a file and not a folder
            if (error.message !== 'Not exists') {
                throw error;
            }
        }

        try {
            await this.adapter.unlinkAsync(adapter, name, options);
        } catch (error) {
            if (error.message !== 'Not exists') {
                throw error;
            }
            // else ignore, because folder cannot be deleted
        }
    }

    /**
     * Convert errors into strings and then call cb
     *
     * @param callback Callback function
     * @param error Error
     * @param args Arguments passed to callback
     */
    static _fixCallback(
        callback: SocketCallback | null | undefined,
        error: string | Error | null | undefined,
        ...args: any[]
    ): void {
        if (typeof callback !== 'function') {
            return;
        }

        if (error instanceof Error) {
            error = error.message;
        }

        callback(error, ...args);
    }

    _checkPermissions(
        socket: WebSocketClient,
        command: PermissionCommands,
        callback: ((error: string | null, ...args: any[]) => void) | undefined,
        ...args: any[]
    ): boolean {
        const _command: string = command;
        // the controller gives the group administrator every right: nothing to look up for its members
        if (!SocketCommands.#seesEverything(socket)) {
            // type: file, object, state, other
            // operation: create, read, write, list, delete, sendto, execute, sendToHost, readLogs
            if (SocketCommands.COMMANDS_PERMISSIONS[_command]) {
                // If permission required
                const commandType: 'object' | 'state' | 'users' | 'other' | 'file' | '' =
                    SocketCommands.COMMANDS_PERMISSIONS[_command].type;

                if (commandType) {
                    if (commandType === 'object') {
                        const operation = SocketCommands.COMMANDS_PERMISSIONS[_command].operation as
                            | 'read'
                            | 'list'
                            | 'write'
                            | 'delete';
                        if (socket._acl?.object?.[operation]) {
                            return true;
                        }
                    } else if (commandType === 'state') {
                        const operation = SocketCommands.COMMANDS_PERMISSIONS[_command].operation as
                            | 'read'
                            | 'list'
                            | 'write'
                            | 'delete'
                            | 'create';
                        if (socket._acl?.state?.[operation]) {
                            return true;
                        }
                    } else if (commandType === 'users') {
                        const operation = SocketCommands.COMMANDS_PERMISSIONS[_command].operation as
                            | 'create'
                            | 'write'
                            | 'delete';
                        if (socket._acl?.users?.[operation]) {
                            return true;
                        }
                    } else if (commandType === 'other') {
                        const operation = SocketCommands.COMMANDS_PERMISSIONS[_command].operation as
                            | 'http'
                            | 'execute'
                            | 'sendto';
                        if (socket._acl?.other?.[operation]) {
                            return true;
                        }
                    } else if (commandType === 'file') {
                        const operation = SocketCommands.COMMANDS_PERMISSIONS[_command].operation as
                            | 'read'
                            | 'list'
                            | 'write'
                            | 'delete'
                            | 'create';
                        if (socket._acl?.file?.[operation]) {
                            return true;
                        }
                    }
                    this.adapter.log.warn(
                        `No permission for "${socket._acl?.user}" to call ${_command}. Need "${commandType}"."${SocketCommands.COMMANDS_PERMISSIONS[_command].operation}"`,
                    );
                } else {
                    return true;
                }
            } else {
                this.adapter.log.warn(`No rule for command: ${_command}`);
            }

            if (typeof callback === 'function') {
                callback(SocketCommands.ERROR_PERMISSION);
            } else {
                if (SocketCommands.COMMANDS_PERMISSIONS[_command]) {
                    socket.emit(SocketCommands.ERROR_PERMISSION, {
                        command,
                        type: SocketCommands.COMMANDS_PERMISSIONS[_command].type,
                        operation: SocketCommands.COMMANDS_PERMISSIONS[_command].operation,
                        args,
                    });
                } else {
                    socket.emit(SocketCommands.ERROR_PERMISSION, { command: _command, args });
                }
            }
            return false;
        }

        return true;
    }

    /**
     * Whether this connection belongs to somebody who may see everything.
     *
     * The administrator group is the whole point of the administrator group, and with authentication
     * switched off every connection is the configured default user - usually exactly that one. So this
     * is the answer for almost every connection there is, and it costs a look at an ACL that the
     * socket layer calculated when the connection was opened.
     *
     * @param socket the connection in question
     */
    static #seesEverything(socket: WebSocketClient): boolean {
        const acl = socket?._acl;
        return acl?.user === 'system.user.admin' || !!acl?.groups?.includes('system.group.administrator');
    }

    /**
     * The object as this connection may see it, if the user is no administrator: `system.config` without the
     * secret of the system, and users without the password hash.
     *
     * The database does the same where an object is read for a user. Events and the objects that the
     * admin keeps in memory do not pass it, so they need it here. The object belongs to all connections,
     * that is why it is copied and not changed.
     *
     * @param socket the connection the object goes to
     * @param id the ID of the object
     * @param obj the object
     */
    protected static objectFor<T extends ioBroker.Object | null | undefined>(
        socket: WebSocketClient,
        id: string,
        obj: T,
    ): T {
        if (id === 'system.config' && obj?.native?.secret !== undefined && !SocketCommands.#seesEverything(socket)) {
            const native = { ...obj.native };
            delete native.secret;
            return { ...obj, native };
        }
        if (SocketCommands.#hasPassword(id, obj) && !SocketCommands.#seesEverything(socket)) {
            const common: Record<string, any> = { ...obj!.common };
            delete common.password;
            return { ...obj, common };
        }
        return obj;
    }

    /**
     * Whether this is a user with a password hash
     *
     * @param id the ID of the object
     * @param obj the object
     */
    static #hasPassword(id: string, obj: ioBroker.Object | null | undefined): boolean {
        return !!id?.startsWith('system.user.') && (obj as ioBroker.UserObject)?.common?.password !== undefined;
    }

    /**
     * The object to write for this connection. A user without administrator rights gets the users without the
     * password hash, so the stored one is taken over, otherwise the user had no password after the write.
     * Newer controllers do this themselves and do not deliver the hash here.
     *
     * @param socket the connection the object comes from
     * @param id the ID of the object
     * @param obj the object to write
     */
    async #objectToWrite(socket: WebSocketClient, id: string, obj: ioBroker.Object): Promise<ioBroker.Object> {
        if (
            !id?.startsWith('system.user.') ||
            !obj ||
            SocketCommands.#hasPassword(id, obj) ||
            SocketCommands.#seesEverything(socket)
        ) {
            return obj;
        }
        const stored = await this.adapter
            .getForeignObjectAsync(id, { user: socket._acl?.user })
            // the write checks the rights itself
            .catch(() => null);
        return SocketCommands.#hasPassword(id, stored)
            ? ({
                  ...obj,
                  common: { ...obj.common, password: (stored as ioBroker.UserObject).common.password },
              } as ioBroker.Object)
            : obj;
    }

    /**
     * Whether the user of this connection may read `id`, as far as it is already known.
     *
     * `undefined` means "not decided yet" - the caller has to let `#decideReadable` ask the database
     * and come back. Decisions are kept per user, not per connection: three browser tabs of the same
     * person ask once.
     *
     * @param socket the connection the event would go to
     * @param question what the event is about
     */
    #mayRead(socket: WebSocketClient, question: ReadQuestion): boolean | undefined {
        const user = socket?._acl?.user;
        if (!user) {
            // a connection without a user has no rights at all, not even to be told that `id` exists
            return false;
        }
        if (SocketCommands.#seesEverything(socket)) {
            return true;
        }
        return this.#readable.get(user)?.get(SocketCommands.#questionKey(question));
    }

    /** What one question is remembered under: the kind, the id, and for a file its name */
    static #questionKey(question: ReadQuestion): string {
        return question.fileName
            ? `${question.type}####${question.id}####${question.fileName}`
            : `${question.type}####${question.id}`;
    }

    /**
     * Ask the database whether the user may read `id`, and remember the answer.
     *
     * The database owns this decision - the ACL of the object, its owner, the groups of the user and
     * the default ACL of the system all go into it, and a second implementation here would drift away
     * from it sooner or later. Everybody who is waiting for the same id is answered together.
     *
     * @param socket the connection the event would go to
     * @param question what the event is about
     * @param andThen what to do once it is decided, with the decision
     */
    #decideReadable(socket: WebSocketClient, question: ReadQuestion, andThen: (allowed: boolean) => void): void {
        // a connection without a user never gets this far: `#mayRead` refuses it outright
        const user = socket._acl!.user as `system.user.${string}`;
        const questionKey = SocketCommands.#questionKey(question);
        const key = `${user}####${questionKey}`;
        const waiting = this.#deciding.get(key);
        if (waiting) {
            waiting.push(andThen);
            return;
        }
        this.#deciding.set(key, [andThen]);
        const generation = this.#readableGeneration;

        const answer = (allowed: boolean): void => {
            if (generation === this.#readableGeneration) {
                this.#rememberDecision(user, questionKey, allowed);
            }
            /*
             * An answer that is too old to be remembered still answers the events that waited for it:
             * a "no" drops them, a "yes" sends them back through `publish`, which - with nothing in
             * memory - asks again under the rights as they are now.
             */
            const callbacks = this.#deciding.get(key) || [];
            this.#deciding.delete(key);
            for (const callback of callbacks) {
                callback(allowed);
            }
        };

        const mayRead = (this.adapter as unknown as AdapterWithMayRead).mayRead;
        if (mayRead) {
            /*
             * The controller answers this itself from js-controller 8.0 on, and it is the only place
             * that knows the whole truth: the ACL of a state rather than of its object, the mode of a
             * single file rather than of the adapter it belongs to.
             */
            mayRead.call(this.adapter, { ...question, user }).then(answer, (e: Error) => {
                this.adapter.log.warn(`Cannot check what "${user}" may read of "${question.id}": ${e.message}`);
                answer(false);
            });
            return;
        }

        /*
         * An older controller cannot be asked, so the object has to stand in for all three. It is
         * coarser - the right on the object instead of the one on the state, the adapter instead of
         * the single file - but it errs the same way: only a refusal of the database counts as "no".
         * That an object does not exist is not a refusal, and `mayRead` of a newer controller says the
         * same, because such a state can be read by anybody.
         */
        // the callback form also returns a promise, which nobody here waits for
        void this.adapter.getForeignObject(question.id, { user }, (error): void => answer(!error));
    }

    /**
     * Keep one decision, and make sure the object changes that would invalidate it arrive here.
     *
     * Nothing of this is needed as long as everybody who is connected sees everything anyway, which is
     * the normal case - so the subscription is taken out where the first decision is made and not
     * before. The events themselves reach `publish` the way every other object change does.
     *
     * @param user whose decision it is
     * @param questionKey what was asked - the kind, the id and for a file its name
     * @param allowed what was decided
     */
    #rememberDecision(user: string, questionKey: string, allowed: boolean): void {
        let decisions = this.#readable.get(user);
        if (!decisions) {
            decisions = new Map();
            this.#readable.set(user, decisions);
        }
        decisions.set(questionKey, allowed);

        if (!this.#watchingObjects) {
            this.#watchingObjects = true;
            /*
             * The ACL of an object can change at any time, and without this the decision above would
             * be kept until the connection goes away. The watch counts as one more subscriber of `*`:
             * a client that subscribed to all objects and gives them up again would otherwise take
             * the subscription of the database away from under it.
             */
            this.subscribes.objectChange ||= {};
            if (this.subscribes.objectChange['*'] === undefined) {
                this.subscribes.objectChange['*'] = 1;
                this.adapter
                    .subscribeForeignObjectsAsync('*')
                    .catch(e =>
                        this.adapter.log.warn(
                            `Cannot watch the objects for the permissions of the clients: ${e.message}`,
                        ),
                    );
            } else {
                this.subscribes.objectChange['*']++;
            }
        }
    }

    /** Forget what was decided about `id`, because the object - and with it its ACL - changed. */
    #forgetReadable(id: string): void {
        this.#readableGeneration++;
        if (id.startsWith('system.user.') || id.startsWith('system.group.') || id === 'system.config') {
            // the rights themselves moved, so nothing that was decided with them still counts
            this.#readable.clear();
            return;
        }
        for (const decisions of this.#readable.values()) {
            // everything that was decided about this id, whatever was asked about it
            for (const questionKey of decisions.keys()) {
                if (questionKey.endsWith(`####${id}`) || questionKey.includes(`####${id}####`)) {
                    decisions.delete(questionKey);
                }
            }
        }
    }

    /**
     * Hold one event until it is decided whether its connection may see it.
     *
     * Only the latest event of the same kind and id waits; a newer one replaces it, so nothing can
     * overtake it. The question is asked once - every further event of that id joins the one that is
     * already open.
     *
     * @param socket the connection the event would go to
     * @param question what the decision is about
     * @param key what identifies this event - its kind and what it is about
     * @param deliver how to send it once it is decided
     */
    #holdUntilDecided(socket: WebSocketClient, question: ReadQuestion, key: string, deliver: () => void): void {
        let waiting = pendingEvents.get(socket);
        if (!waiting) {
            waiting = new Map();
            pendingEvents.set(socket, waiting);
        }
        const first = !waiting.has(key);
        waiting.set(key, deliver);
        if (first) {
            this.#decideReadable(socket, question, allowed => this.#flushPending(socket, key, allowed));
        }
    }

    /**
     * Send the event that waited for a decision, if it may go out after all.
     *
     * What is sent is whatever arrived last while the question was open - a client that subscribes to
     * a state wants its value, not the one it had a moment ago. It goes through `#publishEvent`/`publishFile`
     * again: the subscription may have been given up in the meantime. Usually the decision is in memory
     * by then and the event goes out; only where the object changed while the question was open was
     * the answer not remembered, and the event waits once more for a fresh one.
     *
     * @param socket the connection that waited
     * @param key what identifies the event
     * @param allowed what was decided
     */
    #flushPending(socket: WebSocketClient, key: string, allowed: boolean): void {
        const waiting = pendingEvents.get(socket);
        const deliver = waiting?.get(key);
        if (!deliver || !waiting) {
            return;
        }
        waiting.delete(key);
        if (allowed) {
            deliver();
        }
    }

    /**
     * Give one event to one connection, if it is subscribed to it and may see it.
     *
     * Returns whether the event is on its way to this client: `true` where it was sent, and also
     * where it is waiting for the database to decide whether this user may read the object - the
     * answer to that is not worth holding up every other connection for. `false` means the client is
     * not subscribed to it, or may not see it.
     *
     * @param socket the connection
     * @param type what kind of event it is
     * @param id the object it is about
     * @param obj the state or object as it is sent to the client
     */
    publish(
        socket: WebSocketClient,
        type: SocketSubscribeTypes,
        id: string,
        obj: ioBroker.Object | ioBroker.State | null | undefined,
    ): boolean {
        if (type === 'objectChange') {
            // the ACL of the object travelled with it, so what was decided about it is out of date
            this.#forgetReadable(id);
        }
        return this.#publishEvent(socket, type, id, obj);
    }

    /**
     * Give one event to one connection, see {@link publish}. An event that waited for its decision comes
     * back here and not to `publish`: that would forget the decision just made and ask again, forever.
     *
     * @param socket the connection
     * @param type what kind of event it is
     * @param id the object it is about
     * @param obj the state or object as it is sent to the client
     */
    #publishEvent(
        socket: WebSocketClient,
        type: SocketSubscribeTypes,
        id: string,
        obj: ioBroker.Object | ioBroker.State | null | undefined,
    ): boolean {
        // Only an event the client has subscribed to concerns its session. The session was checked for
        // every event of the system before, so an expired one complained about each of them.
        if (!socket?.subscribe?.[type]?.some(sub => sub.regex.test(id)) || !this.#updateSession(socket)) {
            return false;
        }

        /*
         * Who may know that this exists? A subscription says which ids a client is
         * interested in, never which ids it may see - `subscribe` only asks whether the
         * user may read states at all, so whoever subscribed to `*` was told about every
         * state of the system, the ACL of the single objects notwithstanding.
         */
        const question: ReadQuestion = { type: type === 'objectChange' ? 'object' : 'state', id };
        const allowed = this.#mayRead(socket, question);
        if (allowed === false) {
            return false;
        }
        if (allowed === undefined) {
            // the first event of an id for this user waits for the answer instead of
            // being guessed at
            this.#holdUntilDecided(socket, question, `${type}####${id}`, () =>
                this.#publishEvent(socket, type, id, obj),
            );
            // on its way: either it goes out in a moment, or the user may not see it
            return true;
        }
        // replace language
        if (
            this.context.language &&
            id === 'system.config' &&
            (obj as ioBroker.SystemConfigObject | null | undefined)?.common
        ) {
            (obj as ioBroker.SystemConfigObject).common.language = this.context.language;
        }
        socket.emit(
            type,
            id,
            type === 'objectChange'
                ? SocketCommands.objectFor(socket, id, obj as ioBroker.Object | null | undefined)
                : obj,
        );
        return true;
    }

    /**
     * Give one file event to one connection, if it is subscribed to it and may see it.
     *
     * The decision is taken per file and user. Where the controller has `mayRead`, it answers for the
     * single file, with its own owner and mode as `chownFile` and `chmodFile` set them. An older
     * controller cannot be asked about a file, so the meta object the files belong to - `vis.0` for
     * every file of vis - stands in for it: still one question per file, but every one of them about
     * the adapter. That also works where the file the event is about has just been deleted.
     *
     * The answer means the same as in {@link publish}: `true` where the event is on its way.
     *
     * @param socket the connection
     * @param id the adapter the file belongs to, e.g. `vis.0`
     * @param fileName the path of the file inside it
     * @param size how big it is now, or null where it is gone
     */
    publishFile(socket: WebSocketClient, id: string, fileName: string, size: number | null): boolean {
        const key = `${id}####${fileName}`;
        // as in `publish`: only a file the client has subscribed to concerns its session
        if (!socket?.subscribe?.fileChange?.some(sub => sub.regex.test(key)) || !this.#updateSession(socket)) {
            return false;
        }

        const question: ReadQuestion = { type: 'file', id, fileName };
        const allowed = this.#mayRead(socket, question);
        if (allowed === false) {
            return false;
        }
        if (allowed === undefined) {
            this.#holdUntilDecided(socket, question, `fileChange####${key}`, () =>
                this.publishFile(socket, id, fileName, size),
            );
            return true;
        }
        socket.emit('fileChange', id, fileName, size);
        return true;
    }

    /**
     * The send options for a message triggered by this socket: the user it is sent on behalf of.
     *
     * Objects, states and files have always been read and written with `{ user }` so the database
     * applies the ACLs of the logged-in user. A message had no such channel: the receiving instance saw
     * `from` and nothing else, so every adapter reachable over `sendTo` had to act with its own rights,
     * and could not tell one caller from another. The user travels with the message now: js-controller
     * 7.2.5 and newer put it into the message as `obj.user`, older ones ignore the option, so nothing
     * breaks. A receiver treats the field as optional - where nobody was named there is nothing to
     * check against, which is how every message looked before.
     *
     * @param socket the socket the command came in on
     */
    protected static sendOptionsOf(socket: WebSocketClient): MessageSendOptions | undefined {
        const user = socket?._acl?.user;
        return user ? { user } : undefined;
    }

    publishInstanceMessage(socket: WebSocketClient, sourceInstance: string, messageType: string, data: any): boolean {
        if (this.#clientSubscribes[socket.id]?.[sourceInstance]?.includes(messageType)) {
            socket.emit('im', messageType, sourceInstance, data);
            return true;
        }

        // inform instance about missing subscription
        this.adapter.sendTo(
            sourceInstance,
            'clientSubscribeError',
            { type: messageType, sid: socket.id, reason: 'no one subscribed' },
            undefined,
            SocketCommands.sendOptionsOf(socket),
        );
        return false;
    }

    _showSubscribes(socket: WebSocketClient, type: SocketSubscribeTypes): void {
        if (socket?.subscribe) {
            const s = socket.subscribe[type] || [];
            const ids = [];
            for (let i = 0; i < s.length; i++) {
                ids.push(s[i].pattern);
            }
            this.adapter.log.debug(`Subscribes: ${ids.join(', ')}`);
        } else {
            this.adapter.log.debug('Subscribes: no subscribes');
        }
    }

    isLogEnabled(): boolean {
        return this.#logEnabled;
    }

    subscribe(socket: WebSocketClient | null, type: SocketSubscribeTypes, pattern: string, patternFile?: string): void {
        if (!pattern) {
            this.adapter.log.warn('Empty pattern on subscribe!');
            return;
        }

        this.subscribes[type] ||= {};

        let p;
        let key;
        pattern = pattern.toString();
        if (patternFile && type === 'fileChange') {
            patternFile = patternFile.toString();
            key = `${pattern}####${patternFile}`;
        } else {
            key = pattern;
        }

        try {
            p = pattern2RegEx(key);
        } catch (e) {
            this.adapter.log.error(`Invalid pattern on subscribe: ${e.message}`);
            return;
        }

        if (p === null) {
            this.adapter.log.warn('Empty pattern on subscribe!');
            return;
        }

        let s;
        if (socket) {
            socket.subscribe ||= {};
            socket.subscribe[type] ||= [];
            s = socket.subscribe[type];

            if (s.find(item => item.pattern === key)) {
                return;
            }
            s.push({ pattern: key, regex: new RegExp(p) });
        }

        const options = socket?._acl?.user ? { user: socket._acl.user } : undefined;

        if (this.subscribes[type][key] === undefined) {
            this.subscribes[type][key] = 1;
            if (type === 'stateChange') {
                this.adapter
                    .subscribeForeignStatesAsync(pattern, options)
                    .catch(e => this.adapter.log.error(`Cannot subscribe "${pattern}": ${e.message}`));
            } else if (type === 'objectChange') {
                this.adapter
                    .subscribeForeignObjectsAsync(pattern, options)
                    .catch(e => this.adapter.log.error(`Cannot subscribe "${pattern}": ${e.message}`));
            } else if (type === 'log') {
                if (!this.#logEnabled && this.adapter.requireLog) {
                    this.#logEnabled = true;
                    void this.adapter.requireLog(true, options);
                }
            } else if (type === 'fileChange' && this.adapter.subscribeForeignFiles) {
                void this.adapter
                    .subscribeForeignFiles(pattern, patternFile || '*', options)
                    .catch(e => this.adapter.log.error(`Cannot subscribe "${pattern}": ${e.message}`));
            }
        } else {
            this.subscribes[type][key]++;
        }
    }

    unsubscribe(socket: WebSocketClient, type: SocketSubscribeTypes, pattern: string, patternFile?: string): void {
        if (!pattern) {
            this.adapter.log.warn('Empty pattern on subscribe!');
            return;
        }

        if (!this.subscribes[type]) {
            return;
        }

        let key;
        pattern = pattern.toString();
        if (patternFile && type === 'fileChange') {
            patternFile = patternFile.toString();
            key = `${pattern}####${patternFile}`;
        } else {
            key = pattern;
        }

        const options = socket?._acl?.user ? { user: socket._acl.user } : undefined;

        if (socket && typeof socket === 'object') {
            if (!socket.subscribe?.[type]) {
                return;
            }

            for (let i = socket.subscribe[type].length - 1; i >= 0; i--) {
                if (socket.subscribe[type][i].pattern === key) {
                    // Remove a pattern from a global list
                    if (this.subscribes[type][key] !== undefined) {
                        this.subscribes[type][key]--;
                        if (this.subscribes[type][key] <= 0) {
                            if (type === 'stateChange') {
                                this.adapter
                                    .unsubscribeForeignStatesAsync(pattern, options)
                                    .catch(e =>
                                        this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`),
                                    );
                            } else if (type === 'objectChange') {
                                this.adapter
                                    .unsubscribeForeignObjectsAsync(pattern, options)
                                    .catch(e =>
                                        this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`),
                                    );
                            } else if (type === 'log') {
                                if (this.#logEnabled && this.adapter.requireLog) {
                                    this.#logEnabled = false;
                                    void this.adapter.requireLog(false, options);
                                }
                            } else if (type === 'fileChange' && this.adapter.unsubscribeForeignFiles) {
                                void this.adapter
                                    .unsubscribeForeignFiles(pattern, patternFile || '*', options)
                                    .catch(e =>
                                        this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`),
                                    );
                            }
                            delete this.subscribes[type][key];
                        }
                    }

                    socket.subscribe[type].splice(i, 1);
                    return;
                }
            }
        } else if (key) {
            // Remove a pattern from a global list
            if (this.subscribes[type][key] !== undefined) {
                this.subscribes[type][key]--;
                if (this.subscribes[type][key] <= 0) {
                    if (type === 'stateChange') {
                        this.adapter
                            .unsubscribeForeignStatesAsync(pattern, options)
                            .catch(e => this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`));
                    } else if (type === 'objectChange') {
                        this.adapter
                            .unsubscribeForeignObjectsAsync(pattern, options)
                            .catch(e => this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`));
                    } else if (type === 'log') {
                        if (this.adapter.requireLog && this.#logEnabled) {
                            this.#logEnabled = false;
                            void this.adapter.requireLog(false, options);
                        }
                    } else if (type === 'fileChange' && this.adapter.unsubscribeForeignFiles) {
                        void this.adapter
                            .unsubscribeForeignFiles(pattern, patternFile || '*', options)
                            .catch(e => this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`));
                    }
                    delete this.subscribes[type][key];
                }
            }
        } else {
            for (const pattern of Object.keys(this.subscribes[type])) {
                if (type === 'stateChange') {
                    this.adapter
                        .unsubscribeForeignStatesAsync(pattern, options)
                        .catch(e => this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`));
                } else if (type === 'objectChange') {
                    this.adapter
                        .unsubscribeForeignObjectsAsync(pattern, options)
                        .catch(e => this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`));
                } else if (type === 'log') {
                    // console.log((socket._name || socket.id) + ' requireLog false');
                    if (this.adapter.requireLog && this.#logEnabled) {
                        this.#logEnabled = false;
                        void this.adapter.requireLog(false, options);
                    }
                } else if (type === 'fileChange' && this.adapter.unsubscribeForeignFiles) {
                    const [id, fileName] = pattern.split('####');
                    void this.adapter
                        .unsubscribeForeignFiles(id, fileName, options)
                        .catch(e => this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`));
                }
            }

            this.subscribes[type] = {};
        }
    }

    subscribeSocket(socket: WebSocketClient, type?: SocketSubscribeTypes): void {
        if (!socket?.subscribe) {
            return;
        }

        if (!type) {
            // all
            Object.keys(socket.subscribe).forEach(type => this.subscribeSocket(socket, type as SocketSubscribeTypes));
            return;
        }

        if (!socket.subscribe[type]) {
            return;
        }

        const options = socket?._acl?.user ? { user: socket._acl.user } : undefined;
        this.subscribes[type] ||= {};

        for (let i = 0; i < socket.subscribe[type].length; i++) {
            const pattern = socket.subscribe[type][i].pattern;
            if (this.subscribes[type][pattern] === undefined) {
                this.subscribes[type][pattern] = 1;
                if (type === 'stateChange') {
                    this.adapter
                        .subscribeForeignStatesAsync(pattern, options)
                        .catch(e => this.adapter.log.error(`Cannot subscribe "${pattern}": ${e.message}`));
                } else if (type === 'objectChange') {
                    this.adapter
                        .subscribeForeignObjectsAsync(pattern, options)
                        .catch(e => this.adapter.log.error(`Cannot subscribe "${pattern}": ${e.message}`));
                } else if (type === 'log') {
                    if (this.adapter.requireLog && !this.#logEnabled) {
                        this.#logEnabled = true;
                        void this.adapter.requireLog(true, options);
                    }
                } else if (type === 'fileChange' && this.adapter.subscribeForeignFiles) {
                    const [id, fileName] = pattern.split('####');
                    void this.adapter
                        .subscribeForeignFiles(id, fileName, options)
                        .catch(e => this.adapter.log.error(`Cannot subscribe "${pattern}": ${e.message}`));
                }
            } else {
                this.subscribes[type][pattern]++;
            }
        }
    }

    unsubscribeSocket(socket: WebSocketClient, type?: SocketSubscribeTypes): void {
        if (!socket) {
            return;
        }
        // inform all instances about disconnected socket, also if the socket has never subscribed to anything
        this.#informAboutDisconnect(socket);

        if (!socket.subscribe) {
            return;
        }

        if (!type) {
            // all
            Object.keys(socket.subscribe).forEach(type => this.unsubscribeSocket(socket, type as SocketSubscribeTypes));
            return;
        }

        if (!socket.subscribe[type]) {
            return;
        }

        const options = socket?._acl?.user ? { user: socket._acl.user } : undefined;

        for (let i = 0; i < socket.subscribe[type].length; i++) {
            const pattern = socket.subscribe[type][i].pattern;
            if (this.subscribes[type]?.[pattern] !== undefined) {
                this.subscribes[type][pattern]--;
                if (this.subscribes[type][pattern] <= 0) {
                    if (type === 'stateChange') {
                        this.adapter
                            .unsubscribeForeignStatesAsync(pattern, options)
                            .catch(e => this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`));
                    } else if (type === 'objectChange') {
                        this.adapter
                            .unsubscribeForeignObjectsAsync(pattern, options)
                            .catch(e => this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`));
                    } else if (type === 'log') {
                        if (this.adapter.requireLog && this.#logEnabled) {
                            this.#logEnabled = false;
                            void this.adapter.requireLog(false, options);
                        }
                    } else if (type === 'fileChange' && this.adapter.unsubscribeForeignFiles) {
                        const [id, fileName] = pattern.split('####');
                        void this.adapter
                            .unsubscribeForeignFiles(id, fileName, options)
                            .catch(e => this.adapter.log.error(`Cannot unsubscribe "${pattern}": ${e.message}`));
                    }
                    delete this.subscribes[type][pattern];
                }
            }
        }
    }

    #subscribeStates(
        socket: WebSocketClient,
        pattern: string | string[],
        callback?: (error: string | null) => void,
    ): void {
        if (this._checkPermissions(socket, 'subscribe', callback, pattern)) {
            if (Array.isArray(pattern)) {
                for (let p = 0; p < pattern.length; p++) {
                    this.subscribe(socket, 'stateChange', pattern[p]);
                }
            } else {
                this.subscribe(socket, 'stateChange', pattern);
            }

            if (this.adapter.log.level === 'debug') {
                this._showSubscribes(socket, 'stateChange');
            }

            if (typeof callback === 'function') {
                setImmediate(callback, null);
            }
        }
    }

    #unsubscribeStates(
        socket: WebSocketClient,
        pattern: string | string[],
        callback?: (error: string | null) => void,
    ): void {
        if (this._checkPermissions(socket, 'unsubscribe', callback, pattern)) {
            if (Array.isArray(pattern)) {
                for (let p = 0; p < pattern.length; p++) {
                    this.unsubscribe(socket, 'stateChange', pattern[p]);
                }
            } else {
                this.unsubscribe(socket, 'stateChange', pattern);
            }

            if (this.adapter.log.level === 'debug') {
                this._showSubscribes(socket, 'stateChange');
            }

            if (typeof callback === 'function') {
                setImmediate(callback, null);
            }
        }
    }

    #subscribeFiles(
        socket: WebSocketClient,
        id: string,
        pattern: string | string[],
        callback?: (error: string | null) => void,
    ): void {
        if (this._checkPermissions(socket, 'subscribeFiles', callback, pattern)) {
            if (Array.isArray(pattern)) {
                for (let p = 0; p < pattern.length; p++) {
                    this.subscribe(socket, 'fileChange', id, pattern[p]);
                }
            } else {
                this.subscribe(socket, 'fileChange', id, pattern);
            }

            if (this.adapter.log.level === 'debug') {
                this._showSubscribes(socket, 'fileChange');
            }

            if (typeof callback === 'function') {
                setImmediate(callback, null);
            }
        }
    }

    _unsubscribeFiles(
        socket: WebSocketClient,
        id: string,
        pattern: string | string[],
        callback?: (error: string | null) => void,
    ): void {
        if (this._checkPermissions(socket, 'unsubscribeFiles', callback, pattern)) {
            if (Array.isArray(pattern)) {
                for (let p = 0; p < pattern.length; p++) {
                    this.unsubscribe(socket, 'fileChange', id, pattern[p]);
                }
            } else {
                this.unsubscribe(socket, 'fileChange', id, pattern);
            }

            if (this.adapter.log.level === 'debug') {
                this._showSubscribes(socket, 'fileChange');
            }

            if (typeof callback === 'function') {
                setImmediate(callback, null);
            }
        }
    }

    addCommandHandler(command: string, handler?: (socket: WebSocketClient, ...args: any[]) => void): void {
        if (handler) {
            this.commands[command] = handler;
        } else if (command in this.commands) {
            delete this.commands[command];
        }
    }

    getCommandHandler(command: string): (socket: WebSocketClient, ...args: any[]) => void {
        return this.commands[command];
    }

    /**
     * Converts old structures of config definitions into new one - `adminUI`
     *
     * @param obj Instance or adapter object to be converted
     */
    protected fixAdminUI(obj: ioBroker.AdapterObject | ioBroker.InstanceObject): void {
        if (obj?.common && !obj.common.adminUI) {
            obj.common.adminUI = { config: 'none' };
            if (obj.common.noConfig) {
                obj.common.adminUI.config = 'none';
                // @ts-expect-error this attribute is deprecated but still used
            } else if (obj.common.jsonConfig) {
                obj.common.adminUI.config = 'json';
            } else if (obj.common.materialize) {
                obj.common.adminUI.config = 'materialize';
            } else {
                obj.common.adminUI.config = 'html';
            }

            // @ts-expect-error this attribute is deprecated but still used
            if (obj.common.jsonCustom) {
                obj.common.adminUI.custom = 'json';
            } else if (obj.common.supportCustoms) {
                obj.common.adminUI.custom = 'json';
            }

            if (obj.common.materializeTab && obj.common.adminTab) {
                obj.common.adminUI.tab = 'materialize';
            } else if (obj.common.adminTab) {
                obj.common.adminUI.tab = 'html';
            }

            if (obj.common.adminUI) {
                this.adapter.log.debug(
                    `Please add to "${obj._id.replace(/\.\d+$/, '')}" common.adminUI=${JSON.stringify(
                        obj.common.adminUI,
                    )}`,
                );
            }
        }
    }

    #httpGet(
        url: string,
        callback: (
            error: Error | null | undefined | string,
            result?: { status: number; statusText: string },
            data?: string,
        ) => void,
    ): void {
        this.adapter.log.debug(`httpGet: ${url}`);
        if (axiosGet) {
            try {
                axiosGet(url, {
                    responseType: 'arraybuffer',
                    timeout: 15000,
                    validateStatus: (status: number) => status < 400,
                })
                    .then((result: AxiosResponse) =>
                        callback(null, { status: result.status, statusText: result.statusText }, result.data),
                    )
                    .catch((error: AxiosError) => callback(error));
            } catch (error) {
                callback(error as Error);
            }
        } else {
            callback(new Error('axios is not initialized'));
        }
    }

    // Init common commands that not belong to stats, objects or files
    protected _initCommandsCommon(): void {
        /**
         * #DOCUMENTATION commands
         * Wait till the user is authenticated.
         * As the user authenticates himself, the callback will be called
         *
         * @param socket Socket instance
         * @param callback Callback `(isUserAuthenticated: boolean, isAuthenticationUsed: boolean) => void`
         */
        this.commands.authenticate = (
            socket: WebSocketClient,
            callback: (isUserAuthenticated: boolean, isAuthenticationUsed: boolean) => void,
        ): void => {
            // The answer may come later, when nothing catches the error of a callback that is none
            if (typeof callback !== 'function') {
                return;
            }

            // Authentication is in use and the access token of this socket was not accepted. The client
            // was asked to bring a new one and is fetching it right now, so the answer waits for that
            // instead of starting the GUI on a socket that may do nothing.
            if (socket._secure && !socket._acl?.user) {
                this.adapter.log.debug(
                    `${new Date().toISOString()} Request authenticate: waiting for the announced access token`,
                );
                socket._authPending = callback;
                return;
            }

            if (socket._acl?.user !== null) {
                this.adapter.log.debug(`${new Date().toISOString()} Request authenticate [${socket._acl?.user}]`);
                callback(true, socket._secure);
            } else {
                socket._authPending = callback;
            }
        };

        /**
         * #DOCUMENTATION commands
         * After the access token is updated, this command must be called to update the session (Only for OAuth2)
         *
         * @param socket Socket instance
         * @param accessToken New access token
         * @param callback Callback `(error: string | undefined | null, success?: boolean) => void`
         */
        this.commands.updateTokenExpiration = (
            socket: WebSocketClient,
            accessToken: string,
            callback: (error: string | undefined | null, success?: boolean) => void,
        ): void => {
            // The answer comes later, when nothing catches the error of a callback that is none
            if (typeof callback !== 'function') {
                callback = (): void => {};
            }
            // Check if the user is authenticated
            if (accessToken) {
                void this.adapter.getSession(`a:${accessToken}`, async (token: InternalStorageToken): Promise<void> => {
                    if (!token?.user) {
                        this.adapter.log.silly('No session found');
                        callback('No access token found', false);
                    } else if (socket._acl?.user && socket._acl.user !== `system.user.${token.user}`) {
                        // The command is accepted even when the session of the socket has expired, so it
                        // must not be a way to carry on as somebody else: the token has to belong to the
                        // user the socket was authenticated as.
                        this.adapter.log.warn(
                            `Access token of user "${token.user}" rejected for the socket of ${socket._acl.user}`,
                        );
                        callback('Access token belongs to another user', false);
                    } else if (
                        !(await UserSessionCheck.get(this.adapter).authenticate(socket, token.user, token.passwordMark))
                    ) {
                        callback('User is disabled or got a new password', false);
                    } else {
                        // Replace access token in cookie
                        if (socket.conn.request.headers?.cookie?.includes('access_token=')) {
                            socket.conn.request.headers.cookie = socket.conn.request.headers.cookie.replace(
                                /access_token=[^;]+/,
                                `access_token=${accessToken}`,
                            );
                        }
                        if (socket.conn.request.headers?.authorization?.startsWith('Bearer ')) {
                            socket.conn.request.headers.authorization = `Bearer ${accessToken}`;
                        }
                        if (socket.conn.request.query?.token) {
                            socket.conn.request.query.token = accessToken;
                        }

                        // The socket was opened with a token the server did not accept, so it has no user
                        // yet. The announced token finishes the authentication, and the connection carries
                        // on instead of being thrown away and opened again with the next refresh token.
                        if (!socket._acl?.user && this.authenticateSocket) {
                            this.authenticateSocket(socket, token.user, token.aExp, success =>
                                callback(success ? null : 'Cannot authenticate the socket', success),
                            );
                            return;
                        }

                        socket._sessionExpiresAt = token.aExp;
                        socket.emit('tokenInfo', { expiresAt: token.aExp });
                        callback(null, true);
                    }
                });
            } else {
                callback('No access token found', false);
            }
        };

        /**
         * #DOCUMENTATION commands
         * Write error into ioBroker log
         *
         * @param _socket Socket instance (not used)
         * @param error Error object or error text
         */
        this.commands.error = (_socket: WebSocketClient, error?: Error | string): void => {
            this.adapter.log.error(`Socket error: ${String(error)}`);
        };

        /**
         * #DOCUMENTATION commands
         * Write log entry into ioBroker log
         *
         * @param _socket Socket instance (not used)
         * @param text log text
         * @param level one of `['silly', 'debug', 'info', 'warn', 'error']`. The default is 'debug'.
         */
        this.commands.log = (_socket: WebSocketClient, text: string, level: ioBroker.LogLevel): void => {
            text = String(text);
            if (level === 'error') {
                this.adapter.log.error(text);
            } else if (level === 'warn') {
                this.adapter.log.warn(text);
            } else if (level === 'info') {
                this.adapter.log.info(text);
            } else {
                this.adapter.log.debug(text);
            }
        };

        /**
         * #DOCUMENTATION commands
         * Check if the same feature is supported by the current js-controller
         *
         * @param _socket Socket instance (not used)
         * @param feature feature name like `CONTROLLER_LICENSE_MANAGER`
         * @param callback callback `(error: string | Error | null | undefined, isSupported: boolean) => void`
         */
        this.commands.checkFeatureSupported = (
            _socket: WebSocketClient,
            feature: SupportedFeature,
            callback: (error: string | Error | null | undefined, isSupported?: boolean) => void,
        ): void => {
            if (feature === 'INSTANCE_MESSAGES') {
                SocketCommands._fixCallback(callback, null, true);
            } else if (feature === 'PARTIAL_OBJECT_TREE') {
                SocketCommands._fixCallback(callback, null, true);
            } else if (feature === 'OBJECTS_COUNT') {
                // only the admin variant of these commands has it, and a client that asks must not
                // send a command that nobody answers - it would sit there until its timeout
                SocketCommands._fixCallback(callback, null, !!this.commands.getObjectsCount);
            } else if (feature === 'REDUCED_REPOSITORY') {
                SocketCommands._fixCallback(callback, null, !!this.commands.getReducedRepository);
            } else {
                SocketCommands._fixCallback(callback, null, this.adapter.supportsFeature(feature));
            }
        };

        /**
         * #DOCUMENTATION commands
         * Check if the feature is supported by the specified host
         *
         * @param _socket Socket instance (not used)
         * @param host host name
         * @param feature feature name like `CONTROLLER_LICENSE_MANAGER`
         * @param callback callback `(error: string | Error | null | undefined, isSupported: boolean) => void`
         */
        this.commands.checkFeatureSupportedByHost = (
            _socket: WebSocketClient,
            host: string,
            feature: SupportedFeature,
            callback: (error: string | Error | null | undefined, isSupported?: boolean) => void,
        ): void => {
            let timeout: NodeJS.Timeout | null = null;
            try {
                timeout = setTimeout(() => {
                    timeout = null;
                    SocketCommands._fixCallback(callback, 'Host does not support "checkFeatureSupported" or offline');
                }, 3000);

                this.adapter.sendToHost(host, 'checkFeatureSupported', feature, _response => {
                    if (timeout) {
                        clearTimeout(timeout);
                        timeout = null;
                        const response = _response as unknown as { error?: string; result?: boolean } | null;
                        if (!response) {
                            SocketCommands._fixCallback(callback, 'No response from host');
                        } else if (response.error) {
                            SocketCommands._fixCallback(callback, response.error);
                        } else {
                            SocketCommands._fixCallback(callback, null, !!response.result);
                        }
                    }
                });
            } catch (error) {
                if (timeout) {
                    clearTimeout(timeout);
                    timeout = null;
                }
                if (typeof callback === 'function') {
                    setImmediate(() => SocketCommands._fixCallback(callback, error));
                }
            }
        };

        /**
         * #DOCUMENTATION commands
         * Get the history data from the specific instance
         *
         * @param socket Socket instance
         * @param id object ID
         * @param options History options
         * @param callback callback `(error: string | Error | null | undefined, result: ioBroker.GetHistoryResult) => void`
         */
        this.commands.getHistory = (
            socket: WebSocketClient,
            id: string,
            options: ioBroker.GetHistoryOptions,
            callback: (error: string | Error | null | undefined, result: ioBroker.GetHistoryResult) => void,
        ): void => {
            if (this._checkPermissions(socket, 'getStateHistory', callback, id)) {
                if (typeof options === 'string') {
                    options = {
                        instance: options,
                    };
                }
                options ||= {};
                // @ts-expect-error fixed in js-controller
                options.user = socket._acl?.user;
                options.aggregate ||= 'none';
                try {
                    this.adapter.getHistory(id, options, (error, ...args) =>
                        SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[getHistory] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION commands
         * Read content of HTTP(s) page server-side (without CORS and stuff)
         *
         * @param socket Socket instance
         * @param url Page URL
         * @param callback callback `(error: Error | null, result?: { status: number; statusText: string }, data?: string) => void`
         */
        this.commands.httpGet = (
            socket: WebSocketClient,
            url: string,
            callback: (
                error: Error | null | undefined | string,
                result?: { status: number; statusText: string },
                data?: string,
            ) => void,
        ): void => {
            if (this._checkPermissions(socket, 'httpGet', callback, url)) {
                if (axiosGet) {
                    this.#httpGet(url, callback);
                } else {
                    void import('axios').then(({ default: axios }): void => {
                        axiosGet ||= axios.get;
                        this.#httpGet(url, callback);
                    });
                }
            }
        };

        /**
         * #DOCUMENTATION commands
         * Send the message to specific instance.
         * Needs the permission `other.sendto`, except for `checkLicense` to `vis.N` or `vis-2.N` and `dm:loadItems` to `devices.N`.
         *
         * @param socket Socket instance
         * @param adapterInstance instance name, e.g. `history.0`
         * @param command command name
         * @param message the message is instance-dependent
         * @param callback callback `(result: any) => void`
         */
        this.commands.sendTo = (
            socket: WebSocketClient,
            adapterInstance: string,
            command: string,
            message: any,
            callback: (result: any) => void,
        ): void => {
            if (
                isMessageWithoutPermission(socket, adapterInstance, command, message) ||
                this._checkPermissions(socket, 'sendTo', callback, command)
            ) {
                try {
                    this.adapter.sendTo(
                        adapterInstance,
                        command,
                        message,
                        res => typeof callback === 'function' && setImmediate(() => callback(res)),
                        SocketCommands.sendOptionsOf(socket),
                    );
                } catch (error) {
                    if (typeof callback === 'function') {
                        setImmediate(() => callback({ error }));
                    }
                }
            }
        };

        /**
         * #DOCUMENTATION commands
         * Send a message to the specific host.
         * Needs the permission `other.sendto` for commands that only read information, like `getRepository`, `getInstalled`, `getHostInfo` or `getLogs`, and `other.execute` for all others.
         * Host can answer to the following commands: `cmdExec, getRepository, getInstalled, getInstalledAdapter, getVersion, getDiagData, getLocationOnDisk, getDevList, getLogs, getHostInfo, delLogs, readDirAsZip, writeDirAsZip, readObjectsAsZip, writeObjectsAsZip, checkLogging, updateMultihost, readDiskDir, moveInstance`.
         *
         * @param socket Socket instance
         * @param host Host name. With or without 'system.host.' prefix
         * @param command Host command
         * @param message the message is command-specific
         * @param callback callback `(result: { error?: string; result?: any }) => void`
         */
        this.commands.sendToHost = (
            socket: WebSocketClient,
            host: string,
            command:
                | 'shell'
                | 'cmdExec'
                | 'getRepository'
                | 'getInstalled'
                | 'getInstalledAdapter'
                | 'getVersion'
                | 'getDiagData'
                | 'getLocationOnDisk'
                | 'getDevList'
                | 'getLogs'
                | 'getLogFile'
                | 'getLogFiles'
                | 'getHostInfo'
                | 'getHostInfoShort'
                | 'delLogs'
                | 'readDirAsZip'
                | 'writeDirAsZip'
                | 'readObjectsAsZip'
                | 'writeObjectsAsZip'
                | 'checkLogging'
                | 'updateMultihost'
                | 'upgradeController'
                | 'upgradeAdapterWithWebserver'
                | 'getInterfaces'
                | 'upload'
                | 'rebuildAdapter'
                | 'readBaseSettings'
                | 'writeBaseSettings'
                | 'addNotification'
                | 'clearNotifications'
                | 'getNotifications'
                | 'updateLicenses'
                | 'upgradeOsPackages'
                | 'restartController'
                | 'sendToSentry'
                | 'readDiskFile'
                | 'deleteDiskFile'
                | 'readDiskDir'
                | 'moveInstance',
            message: any,
            callback: (result: { error?: string; result?: any }) => void,
        ): void => {
            if (
                this._checkPermissions(
                    socket,
                    HOST_COMMANDS_WITH_SENDTO.has(command) ? 'sendToHost' : 'cmdExec',
                    (error: string | null) => callback?.({ error: error || SocketCommands.ERROR_PERMISSION }),
                    command,
                )
            ) {
                // Try to decode this file locally as redis has a limitation for files bigger than 20MB
                if (command === 'writeDirAsZip' && message?.data?.length > 1024 * 1024) {
                    let buffer;
                    try {
                        buffer = Buffer.from(message.data, 'base64');
                    } catch (error) {
                        this.adapter.log.error(`Cannot convert data: ${error.toString()}`);
                        callback?.({ error: `Cannot convert data: ${error.toString()}` });
                        return;
                    }

                    zipFiles ||= commonTools.zipFiles;

                    zipFiles
                        .writeDirAsZip(
                            this.adapter, // normally we have to pass here the internal "objects" object, but as
                            // only writeFile is used, and it has the same name, we can pass here the
                            // adapter, which has the function with the same name and arguments
                            message.id,
                            message.name,
                            buffer,
                            message.options,
                            (error: Error) => callback({ error: error?.toString() }), // this is for back compatibility with js-controller@4.0 or older
                        )
                        .then(() => callback({}))
                        .catch((error: Error): void => {
                            this.adapter.log.error(`Cannot write zip file as folder: ${error.toString()}`);
                            if (callback) {
                                callback({ error: error?.toString() });
                            }
                        });
                } else if (this._sendToHost) {
                    this._sendToHost(host, command, message, callback);
                } else {
                    try {
                        // the 5th parameter exists from js-controller 7.2.5 on; an older one
                        // ignores the extra argument
                        const sendToHost = this.adapter.sendToHost as (
                            host: string,
                            command: string,
                            message: any,
                            callback?: ioBroker.MessageCallback,
                            options?: MessageSendOptions,
                        ) => void;
                        sendToHost.call(
                            this.adapter,
                            host,
                            command,
                            message,
                            callback as ioBroker.MessageCallback,
                            SocketCommands.sendOptionsOf(socket),
                        );
                    } catch (error) {
                        if (callback) {
                            callback({ error });
                        }
                    }
                }
            }
        };

        /**
         * #DOCUMENTATION commands
         * Ask server is authentication enabled, and if the user authenticated
         *
         * @param socket Socket instance
         * @param callback callback `(isUserAuthenticated: boolean | Error | string, isAuthenticationUsed: boolean) => void`
         */
        this.commands.authEnabled = (
            socket: WebSocketClient,
            callback: (isUserAuthenticated: boolean | Error | string, isAuthenticationUsed: boolean) => void,
        ): void => {
            if (
                this._checkPermissions(
                    socket,
                    'authEnabled',
                    callback as (error: string | null, ...args: any[]) => void,
                )
            ) {
                if (typeof callback === 'function') {
                    // @ts-expect-error auth could exist in adapter settings
                    callback(this.adapter.config.auth, (socket._acl?.user || '').replace(/^system\.user\./, ''));
                } else {
                    this.adapter.log.warn('[authEnabled] Invalid callback');
                }
            }
        };

        /**
         * #DOCUMENTATION commands
         * Logout user
         *
         * @param socket Socket instance
         * @param callback callback `(error?: Error) => void`
         */
        this.commands.logout = (socket: WebSocketClient, callback?: ioBroker.ErrorCallback): void => {
            if (typeof callback !== 'function') {
                callback = undefined;
            }
            // The session that has to be destroyed. `socket.id` must not be used for that:
            // it is only a transport identifier, generated per connection by @iobroker/ws-server,
            // and never a session id.
            const sessionID: string | undefined = socket._sessionID || socket.conn.request.sessionID || undefined;

            // try to extract access token
            let accessToken: string | undefined;
            if (socket.conn.request.headers?.authorization?.startsWith('Bearer ')) {
                accessToken = socket.conn.request.headers.authorization.split(' ')[1];
            }
            if (!accessToken) {
                // socket.io has "_query" and not "query" in the request
                accessToken =
                    (socket.conn.request.query?.token as string) ||
                    ((socket.conn.request as any)._query?.token as string);
            }
            if (!accessToken) {
                const part = socket.conn.request.headers?.cookie
                    ?.split(';')
                    .find(part => part.trim().startsWith('access_token='));
                if (part) {
                    accessToken = part.trim().split('=')[1];
                }
            }
            if (accessToken) {
                void this.adapter.getSession(`a:${accessToken}`, (token: InternalStorageToken): void => {
                    if (token?.aToken) {
                        void this.adapter.destroySession(`a:${token.aToken}`, () => {
                            void this.adapter.destroySession(`r:${token.rToken}`, () => {
                                if (sessionID) {
                                    void this.adapter.destroySession(sessionID, callback);
                                } else if (callback) {
                                    callback();
                                }
                            });
                        });
                    } else {
                        if (sessionID) {
                            void this.adapter.destroySession(sessionID, callback);
                        } else if (callback) {
                            callback();
                        }
                    }
                });
            } else if (sessionID) {
                void this.adapter.destroySession(sessionID, callback);
            } else if (callback) {
                callback(new Error('No session'));
            }
        };

        /**
         * #DOCUMENTATION commands
         * List commands and permissions
         *
         * @param _socket Socket instance (not used)
         * @param callback callback `(permissions: Record<string, { type: 'object' | 'state' | 'users' | 'other' | 'file' | ''; operation: SocketOperation }>) => void`
         */
        this.commands.listPermissions = (
            _socket: WebSocketClient,
            callback: (
                permissions: Record<
                    string,
                    { type: 'object' | 'state' | 'users' | 'other' | 'file' | ''; operation: SocketOperation }
                >,
            ) => void,
        ): void => {
            if (typeof callback === 'function') {
                callback(SocketCommands.COMMANDS_PERMISSIONS);
            } else {
                this.adapter.log.warn('[listPermissions] Invalid callback');
            }
        };

        /**
         * #DOCUMENTATION commands
         * Get user permissions
         *
         * @param socket Socket instance
         * @param callback callback `(error: string | null | undefined, userPermissions?: SocketACL | null) => void`
         */
        this.commands.getUserPermissions = (
            socket: WebSocketClient,
            callback: (error: string | null | undefined, userPermissions?: SocketACL | null) => void,
        ): void => {
            if (this._checkPermissions(socket, 'getUserPermissions', callback)) {
                if (typeof callback === 'function') {
                    callback(null, socket._acl);
                } else {
                    this.adapter.log.warn('[getUserPermissions] Invalid callback');
                }
            }
        };

        /**
         * #DOCUMENTATION commands
         * Get the adapter version. Not the socket-classes version!
         *
         * @param socket Socket instance
         * @param callback callback `(error: string | Error | null | undefined, version: string | undefined, adapterName: string) => void`
         */
        this.commands.getVersion = (
            socket: WebSocketClient,
            callback: (
                error: string | Error | null | undefined,
                version: string | undefined,
                adapterName: string,
            ) => void,
        ): void => {
            if (this._checkPermissions(socket, 'getVersion', callback)) {
                if (typeof callback === 'function') {
                    callback(null, this.adapter.version, this.adapter.name);
                } else {
                    this.adapter.log.warn('[getVersion] Invalid callback');
                }
            }
        };

        /**
         * #DOCUMENTATION commands
         * Get adapter name: "iobroker.ws", "iobroker.socketio", "iobroker.web", "iobroker.admin"
         *
         * @param socket Socket instance
         * @param callback callback `(error: string | Error | null | undefined, version: string | undefined, adapterName: string) => void`
         */
        this.commands.getAdapterName = (
            socket: WebSocketClient,
            callback: (error: string | Error | null | undefined, adapterName: string) => void,
        ): void => {
            if (this._checkPermissions(socket, 'getAdapterName', callback)) {
                if (typeof callback === 'function') {
                    callback(null, this.adapter.name || 'unknown');
                } else {
                    this.adapter.log.warn('[getAdapterName] Invalid callback');
                }
            }
        };
    }

    /** Init commands for files */
    protected _initCommandsFiles(): void {
        /**
         * #DOCUMENTATION files
         * Read a file from ioBroker DB
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param fileName file name, e.g. `main/vis-views.json`
         * @param callback Callback `(error: null | undefined | Error | string, data: Buffer | string, mimeType: string) => void`
         */
        this.commands.readFile = (
            socket: WebSocketClient,
            adapter: string,
            fileName: string,
            callback: (error: null | undefined | Error | string, data: Buffer | string, mimeType: string) => void,
        ): void => {
            if (this._checkPermissions(socket, 'readFile', callback, fileName)) {
                try {
                    this.adapter.readFile(adapter, fileName, { user: socket._acl?.user }, (error, ...args) =>
                        SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[readFile] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Read a file from ioBroker DB as base64 string
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param fileName file name, e.g. `main/vis-views.json`
         * @param callback Callback `(error: null | undefined | Error | string, base64: string, mimeType: string) => void`
         */
        this.commands.readFile64 = (
            socket: WebSocketClient,
            adapter: string,
            fileName: string,
            callback: (error: null | undefined | Error | string, base64?: string, mimeType?: string) => void,
        ): void => {
            if (this._checkPermissions(socket, 'readFile64', callback, fileName)) {
                try {
                    this.adapter.readFile(
                        adapter,
                        fileName,
                        { user: socket._acl?.user },
                        (error: Error | string | null | undefined, buffer?: Buffer | string, type?: string): void => {
                            let data64: string | undefined;
                            if (buffer) {
                                try {
                                    if (
                                        type === 'application/json' ||
                                        type === 'application/json5' ||
                                        fileName.toLowerCase().endsWith('.json5')
                                    ) {
                                        data64 = Buffer.from(encodeURIComponent(buffer as string)).toString('base64');
                                    } else {
                                        if (typeof buffer === 'string') {
                                            data64 = Buffer.from(buffer).toString('base64');
                                        } else {
                                            data64 = buffer.toString('base64');
                                        }
                                    }
                                } catch (error) {
                                    this.adapter.log.error(`[readFile64] Cannot convert data: ${error.toString()}`);
                                }
                            }

                            // Convert buffer to base 64; the error as text, as all other commands send it (socket.io
                            // would send an Error object as `{}`)
                            if (typeof callback === 'function') {
                                SocketCommands._fixCallback(callback, error, data64 || '', type);
                            } else {
                                this.adapter.log.warn('[readFile64] Invalid callback');
                            }
                        },
                    );
                } catch (error) {
                    this.adapter.log.error(`[readFile64] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Write a file into ioBroker DB as base64 string
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param fileName file name, e.g. `main/vis-views.json`
         * @param data64 file content as base64 string
         * @param options optional `{mode: 0x0644}`
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.writeFile64 = (
            socket: WebSocketClient,
            adapter: string,
            fileName: string,
            data64: string,
            options: { mode?: number } | ((error: null | undefined | Error | string) => void),
            callback?: (error: null | undefined | Error | string) => void,
        ): void => {
            let _options: { mode?: number; user: string | undefined };
            if (typeof options === 'function') {
                callback = options;
                _options = { user: socket._acl?.user };
            } else if (!options || options.mode === undefined) {
                _options = { user: socket._acl?.user };
            } else {
                _options = { user: socket._acl?.user, mode: options.mode };
            }

            if (this._checkPermissions(socket, 'writeFile64', callback, fileName)) {
                if (!data64) {
                    return SocketCommands._fixCallback(callback, 'No data provided');
                }

                // Convert base 64 to buffer
                try {
                    const buffer = Buffer.from(data64, 'base64');
                    this.adapter.writeFile(adapter, fileName, buffer, _options, (error, ...args): void =>
                        SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[writeFile64] Cannot convert data: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, `Cannot convert data: ${error.toString()}`);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Write a file into ioBroker DB as text
         *
         * This function is overloaded in admin (because admin accepts only base64)
         *
         * @deprecated
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param fileName file name, e.g. `main/vis-views.json`
         * @param data file content as text
         * @param options optional `{mode: 0x0644}`
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.writeFile = (
            socket: WebSocketClient,
            adapter: string,
            fileName: string,
            data: string,
            options?: { mode?: number } | ((error: null | undefined | Error | string) => void),
            callback?: (error: null | undefined | Error | string) => void,
        ): void => {
            if (typeof options === 'function') {
                callback = options;
                options = undefined;
            }
            if (this._checkPermissions(socket, 'writeFile', callback, fileName)) {
                let _options: { mode?: number; user: string | undefined };
                if (!options || options.mode === undefined) {
                    _options = { user: socket._acl?.user };
                } else {
                    _options = { user: socket._acl?.user, mode: options.mode };
                }
                this.adapter.log.debug('writeFile deprecated. Please use writeFile64');

                try {
                    this.adapter.writeFile(adapter, fileName, data, _options, (error, ...args) =>
                        SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[writeFile] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Delete a file in ioBroker DB
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param name file name, e.g. `main/vis-views.json`
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.unlink = (
            socket: WebSocketClient,
            adapter: string,
            name: string,
            callback: (error: null | undefined | Error | string) => void,
        ): void => {
            if (this._checkPermissions(socket, 'unlink', callback, name)) {
                try {
                    this.#unlink(adapter, name, { user: socket._acl?.user })
                        .then(() => SocketCommands._fixCallback(callback, undefined))
                        .catch(error => SocketCommands._fixCallback(callback, error));
                } catch (error) {
                    this.adapter.log.error(`[unlink] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Delete a file in ioBroker DB (same as "unlink", but only for files)
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param name file name, e.g. `main/vis-views.json`
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.deleteFile = (
            socket: WebSocketClient,
            adapter: string,
            name: string,
            callback: (error: null | undefined | Error | string) => void,
        ): void => {
            if (this._checkPermissions(socket, 'unlink', callback, name)) {
                try {
                    this.adapter.unlink(adapter, name, { user: socket._acl?.user }, (error, ...args) =>
                        SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[deleteFile] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Delete folder in ioBroker DB (same as `unlink`, but only for folders)
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param name folder name, e.g. `main`
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.deleteFolder = (
            socket: WebSocketClient,
            adapter: string,
            name: string,
            callback: (error: null | undefined | Error | string) => void,
        ): void => {
            if (this._checkPermissions(socket, 'unlink', callback, name)) {
                try {
                    this.#unlink(adapter, name, { user: socket._acl?.user })
                        .then(() => SocketCommands._fixCallback(callback, null))
                        .catch(error => SocketCommands._fixCallback(callback, error));
                } catch (error) {
                    this.adapter.log.error(`[deleteFolder] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Rename a file in ioBroker DB
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param oldName current file name, e.g. `main/vis-views.json`
         * @param newName new file name, e.g. `main/vis-views-new.json`
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.renameFile = (
            socket: WebSocketClient,
            adapter: string,
            oldName: string,
            newName: string,
            callback: (error: null | undefined | Error | string) => void,
        ): void => {
            if (this._checkPermissions(socket, 'rename', callback, oldName)) {
                try {
                    this.adapter.rename(
                        adapter,
                        oldName,
                        newName,
                        { user: socket._acl?.user },
                        (error, ...args): void => SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[renameFile] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Rename file or folder in ioBroker DB
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param oldName current file name, e.g. `main/vis-views.json`
         * @param newName new file name, e.g. `main/vis-views-new.json`
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.rename = (
            socket: WebSocketClient,
            adapter: string,
            oldName: string,
            newName: string,
            callback: (error: null | undefined | Error | string) => void,
        ): void => {
            if (this._checkPermissions(socket, 'rename', callback, oldName)) {
                try {
                    this.#rename(adapter, oldName, newName, { user: socket._acl?.user })
                        .then(() => SocketCommands._fixCallback(callback, undefined))
                        .catch(error => SocketCommands._fixCallback(callback, error));
                } catch (error) {
                    this.adapter.log.error(`[rename] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Create a folder in ioBroker DB
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param dirName desired folder name, e.g. `main`
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.mkdir = (
            socket: WebSocketClient,
            adapter: string,
            dirName: string,
            callback: (error: null | undefined | Error | string) => void,
        ): void => {
            if (this._checkPermissions(socket, 'mkdir', callback, dirName)) {
                try {
                    this.adapter.mkdir(adapter, dirName, { user: socket._acl?.user }, (error, ...args) =>
                        SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[mkdir] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Read the content of the folder in ioBroker DB
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param dirName folder name, e.g. `main`
         * @param options for future use
         * @param callback Callback `(error: null | undefined | Error | string, files: Array<{file: string, isDir: boolean, stats: {size: number}, modifiedAt: number, acl: {owner: string, ownerGroup: string, permissions: number, read: boolean, write: boolean}}>) => void`
         */
        this.commands.readDir = (
            socket: WebSocketClient,
            adapter: string,
            dirName: string,
            options: object | ((error: null | undefined | Error | string, files: ioBroker.ReadDirResult[]) => void),
            callback?: (error: null | undefined | Error | string, files: ioBroker.ReadDirResult[]) => void,
        ): void => {
            if (typeof options === 'function') {
                callback = options as (
                    error: null | undefined | Error | string,
                    files: ioBroker.ReadDirResult[],
                ) => void;
            }
            if (this._checkPermissions(socket, 'readDir', callback, dirName)) {
                try {
                    this.adapter.readDir(adapter, dirName, { user: socket._acl?.user }, (error, ...args): void =>
                        SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[readDir] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Change a file mode in ioBroker DB
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param fileName file name, e.g. `main/vis-views.json`
         * @param options options `{mode: 0x644}`
         * @param options.mode File mode in linux format 0x644. The first digit is a user, the second is a group, third others. Bit 1 is `execute`, bit 2 is `write`, bit 3 is `read`
         * @param callback Callback `(error: string | Error | null | undefined) => void`
         */
        this.commands.chmodFile = (
            socket: WebSocketClient,
            adapter: string,
            fileName: string,
            options: { mode?: number },
            callback?: (error: string | Error | null | undefined) => void,
        ): void => {
            let _options: { mode?: number; user: string | undefined };
            if (options?.mode !== undefined) {
                _options = { user: socket._acl?.user, mode: options.mode };
            } else {
                this.adapter.log.error(`[chownFile] ERROR: no options`);
                SocketCommands._fixCallback(callback, 'no options');
                return;
            }

            if (this._checkPermissions(socket, 'chmodFile', callback, fileName)) {
                try {
                    this.adapter.chmodFile(adapter, fileName, _options, (error, ...args): void =>
                        SocketCommands._fixCallback(callback as SocketCallback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[chmodFile] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback as SocketCallback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Change file owner in ioBroker DB
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param fileName file name, e.g. `main/vis-views.json`
         * @param options options `{owner: 'system.user.user', ownerGroup: 'system.group.administrator'}` or `system.user.user`. If ownerGroup is not defined, it will be taken from an owner.
         * @param options.owner New owner, like 'system.user.user'
         * @param options.ownerGroup New owner group, like 'system.group.administrator' If ownerGroup is not defined, it will be taken from an owner.
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.chownFile = (
            socket: WebSocketClient,
            adapter: string,
            fileName: string,
            options: { owner: `system.user.${string}`; ownerGroup?: `system.group.${string}` },
            callback?: (error: null | undefined | Error | string) => void,
        ): void => {
            let _options: {
                owner?: `system.user.${string}`;
                ownerGroup?: `system.group.${string}`;
                user: string | undefined;
            };
            if (options) {
                _options = { user: socket._acl?.user, owner: options.owner, ownerGroup: options.ownerGroup };
            } else {
                this.adapter.log.error(`[chownFile] ERROR: no options`);
                SocketCommands._fixCallback(callback, 'no options');
                return;
            }

            if (this._checkPermissions(socket, 'chownFile', callback, fileName)) {
                try {
                    this.adapter.chownFile(adapter, fileName, _options, (error, ...args) =>
                        SocketCommands._fixCallback(callback as SocketCallback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[chownFile] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Check if the file or folder exists in ioBroker DB
         *
         * @param socket Socket instance
         * @param adapter instance name, e.g. `vis.0`
         * @param fileName file name, e.g. `main/vis-views.json`
         * @param callback Callback `(error: null | undefined | Error | string, exists?: boolean) => void`
         */
        this.commands.fileExists = (
            socket: WebSocketClient,
            adapter: string,
            fileName: string,
            callback: (error: null | undefined | Error | string, exists?: boolean) => void,
        ): void => {
            if (this._checkPermissions(socket, 'fileExists', callback, fileName)) {
                try {
                    this.adapter.fileExists(adapter, fileName, { user: socket._acl?.user }, (error, ...args) =>
                        SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[fileExists] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION files
         * Subscribe to file changes in ioBroker DB
         *
         * @param socket Socket instance
         * @param id instance name, e.g. `vis.0` or any object ID of type `meta`. `id` could have wildcards `*` too.
         * @param pattern file name pattern, e.g. `main/*.json` or array of names
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.subscribeFiles = (
            socket: WebSocketClient,
            id: string,
            pattern: string | string[],
            callback: (error: null | undefined | Error | string) => void,
        ): void => {
            return this.#subscribeFiles(socket, id, pattern, callback);
        };

        /**
         * #DOCUMENTATION files
         * Unsubscribe from file changes in ioBroker DB
         *
         * @param socket Socket instance
         * @param id instance name, e.g. `vis.0` or any object ID of type `meta`. `id` could have wildcards `*` too.
         * @param pattern file name pattern, e.g. `main/*.json` or array of names
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.unsubscribeFiles = (
            socket: WebSocketClient,
            id: string,
            pattern: string | string[],
            callback: (error: null | undefined | Error | string) => void,
        ): void => {
            return this._unsubscribeFiles(socket, id, pattern, callback);
        };

        /**
         * #DOCUMENTATION commands
         * Read all instances of the given adapter, or all instances of all adapters if adapterName is not defined
         *
         * @param socket Socket instance
         * @param adapterName adapter name, e.g. `history`. To get all instances of all adapters, just place here "".
         * @param callback callback `(error: null | undefined | Error | string, instanceList?: ioBroker.InstanceObject[]) => void`
         */
        this.commands.getAdapterInstances = (
            socket: WebSocketClient,
            adapterName: string | undefined,
            callback: (error: null | undefined | Error | string, instanceList?: ioBroker.InstanceObject[]) => void,
        ): void => {
            if (typeof callback === 'function') {
                if (this._checkPermissions(socket, 'getObject', callback)) {
                    let _adapterName =
                        adapterName !== undefined && adapterName !== null ? adapterName : this.adapterName || '';
                    if (_adapterName) {
                        _adapterName += '.';
                    }
                    try {
                        this.adapter.getObjectView(
                            'system',
                            'instance',
                            {
                                startkey: `system.adapter.${_adapterName}`,
                                endkey: `system.adapter.${_adapterName}\u9999`,
                            },
                            { user: socket._acl?.user },
                            (error, doc): void => {
                                if (error) {
                                    callback(error);
                                } else {
                                    callback(
                                        null,
                                        doc?.rows
                                            .map(item => {
                                                const obj = item.value;
                                                if (obj.common) {
                                                    delete obj.common.news;
                                                }
                                                this.fixAdminUI(obj);
                                                return obj;
                                            })
                                            .filter(obj => obj && (!adapterName || obj.common?.name === adapterName)),
                                    );
                                }
                            },
                        );
                    } catch (error) {
                        this.adapter.log.error(`[getAdapterInstances] ERROR: ${error.toString()}`);
                        SocketCommands._fixCallback(callback, error);
                    }
                }
            }
        };
    }

    /** Init commands for states */
    protected _initCommandsStates(): void {
        /**
         * #DOCUMENTATION states
         * Get states by pattern of current adapter
         *
         * @param socket Socket instance
         * @param pattern optional pattern, like `system.adapter.*` or array of state IDs. If the pattern is omitted, you will get ALL states of current adapter
         * @param callback callback `(error: null | undefined | Error | string, states?: Record<string, ioBroker.State>) => void`
         */
        this.commands.getStates = (
            socket: WebSocketClient,
            pattern: string | string[] | undefined,
            callback: (error: null | undefined | Error | string, states?: Record<string, ioBroker.State>) => void,
        ): void => {
            if (this._checkPermissions(socket, 'getStates', callback, pattern)) {
                if (typeof pattern === 'function') {
                    callback = pattern;
                    pattern = undefined;
                }
                if (typeof callback === 'function') {
                    try {
                        this.adapter.getForeignStates(pattern || '*', { user: socket._acl?.user }, (error, ...args) =>
                            SocketCommands._fixCallback(callback, error, ...args),
                        );
                    } catch (error) {
                        this.adapter.log.error(`[getStates] ERROR: ${error.toString()}`);
                        SocketCommands._fixCallback(callback, error);
                    }
                } else {
                    this.adapter.log.warn('[getStates] Invalid callback');
                }
            }
        };

        /**
         * #DOCUMENTATION states
         * Same as getStates
         *
         * @deprecated
         * @param socket Socket instance
         * @param pattern pattern like `system.adapter.*` or array of state IDs
         * @param callback callback `(error: null | undefined | Error | string, states?: Record<string, ioBroker.State>) => void`
         */
        this.commands.getForeignStates = (
            socket: WebSocketClient,
            pattern: string | string[],
            callback: (error: null | undefined | Error | string, states?: Record<string, ioBroker.State>) => void,
        ): void => {
            this.commands.getStates(socket, pattern, callback);
        };

        /**
         * #DOCUMENTATION states
         * Get a state by ID
         *
         * @param socket Socket instance
         * @param id State ID, e.g. `system.adapter.admin.0.memRss`
         * @param callback Callback `(error: null | undefined | Error | string, state?: ioBroker.State) => void`
         */
        this.commands.getState = (
            socket: WebSocketClient,
            id: string,
            callback: (error: null | undefined | Error | string, state?: ioBroker.State) => void,
        ): void => {
            if (this._checkPermissions(socket, 'getState', callback, id)) {
                if (typeof callback === 'function') {
                    if (this.states?.[id]) {
                        callback(null, this.states[id]);
                    } else {
                        try {
                            void this.adapter
                                .getForeignStateAsync(id, { user: socket._acl?.user })
                                .then(state => SocketCommands._fixCallback(callback, null, state))
                                .catch(error => {
                                    this.adapter.log.error(`[getState] ERROR: ${error.toString()}`);
                                    SocketCommands._fixCallback(callback, error);
                                });
                        } catch (error) {
                            this.adapter.log.error(`[getState] ERROR: ${error.toString()}`);
                            SocketCommands._fixCallback(callback, error);
                        }
                    }
                } else {
                    this.adapter.log.warn('[getState] Invalid callback');
                }
            }
        };

        /**
         * #DOCUMENTATION states
         * Set a state by ID
         *
         * @param socket Socket instance
         * @param id State ID, e.g. `system.adapter.admin.0.memRss`
         * @param state State value or object, e.g. `{val: 123, ack: true}`
         * @param callback Callback `(error: null | undefined | Error | string, state?: ioBroker.State) => void`
         */
        this.commands.setState = (
            socket: WebSocketClient,
            id: string,
            state: ioBroker.SettableState,
            callback: (error: null | undefined | Error | string, state?: ioBroker.State) => void,
        ): void => {
            if (this._checkPermissions(socket, 'setState', callback, id)) {
                if (typeof state !== 'object') {
                    state = { val: state };
                }

                // clear cache
                if (this.states?.[id]) {
                    delete this.states[id];
                }

                try {
                    this.adapter.setForeignState(id, state, { user: socket._acl?.user }, (error, ...args): void =>
                        SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[setState] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION states
         * Get a binary state by ID
         *
         * @deprecated
         * @param _socket Socket instance (not used)
         * @param id State ID, e.g. `javascript.0.binary`
         * @param callback Callback `(error: null | undefined | Error | string, base64?: string) => void`
         */
        this.commands.getBinaryState = (
            _socket: WebSocketClient,
            id: string,
            callback: (error: null | undefined | Error | string, base64?: string) => void,
        ): void => {
            if (typeof callback === 'function') {
                this.adapter.log.warn(`getBinaryState is deprecated, but called for ${id}`);
                callback('This function is deprecated');
            }
        };

        /**
         * #DOCUMENTATION states
         * Set a binary state by ID
         *
         * @deprecated
         * @param _socket Socket instance
         * @param id State ID, e.g. `javascript.0.binary`
         * @param _base64 State value as base64 string. Binary states have no acknowledged flag.
         * @param callback Callback `(error: null | undefined | Error | string) => void`
         */
        this.commands.setBinaryState = (
            _socket: WebSocketClient,
            id: string,
            _base64: string,
            callback: (error: null | undefined | Error | string) => void,
        ): void => {
            if (typeof callback === 'function') {
                this.adapter.log.warn(`setBinaryState is deprecated, but called for ${id}`);
                callback('This function is deprecated');
            }
        };

        /**
         * #DOCUMENTATION states
         * Subscribe to state changes by pattern.
         * The events will come as 'stateChange' events to the socket.
         *
         * @param socket Socket instance
         * @param pattern Pattern like `system.adapter.*` or array of states like `['system.adapter.admin.0.memRss', 'system.adapter.admin.0.memHeapTotal']`
         * @param callback Callback `(error: string | null) => void`
         */
        this.commands.subscribe = (
            socket: WebSocketClient,
            pattern: string | string[],
            callback: (error: string | null) => void,
        ): void => {
            this.#subscribeStates(socket, pattern, callback);
        };

        /**
         * #DOCUMENTATION states
         * Subscribe to state changes by pattern. Same as `subscribe`.
         * The events will come as 'stateChange' events to the socket.
         *
         * @param socket Socket instance
         * @param pattern Pattern like `system.adapter.*` or array of states like `['system.adapter.admin.0.memRss', 'system.adapter.admin.0.memHeapTotal']`
         * @param callback Callback `(error: string | null) => void`
         */
        this.commands.subscribeStates = (
            socket: WebSocketClient,
            pattern: string | string[],
            callback: (error: string | null) => void,
        ): void => {
            this.#subscribeStates(socket, pattern, callback);
        };

        /**
         * #DOCUMENTATION states
         * Unsubscribe from state changes by pattern.
         *
         * @param socket Socket instance
         * @param pattern Pattern like `system.adapter.*` or array of states like `['system.adapter.admin.0.memRss', 'system.adapter.admin.0.memHeapTotal']`
         * @param callback Callback `(error: string | null) => void`
         */
        this.commands.unsubscribe = (
            socket: WebSocketClient,
            pattern: string | string[],
            callback: (error: string | null) => void,
        ): void => {
            this.#unsubscribeStates(socket, pattern, callback);
        };

        /**
         * #DOCUMENTATION states
         * Unsubscribe from state changes by pattern. Same as `unsubscribe`.
         * The events will come as 'stateChange' events to the socket.
         *
         * @param socket Socket instance
         * @param pattern Pattern like `system.adapter.*` or array of states like `['system.adapter.admin.0.memRss', 'system.adapter.admin.0.memHeapTotal']`
         * @param callback Callback `(error: string | null) => void`
         */
        this.commands.unsubscribeStates = (
            socket: WebSocketClient,
            pattern: string | string[],
            callback: (error: string | null) => void,
        ): void => {
            this.#unsubscribeStates(socket, pattern, callback);
        };
    }

    /** Init commands for objects */
    protected _initCommandsObjects(): void {
        /**
         * #DOCUMENTATION objects
         * Get one object.
         *
         * @param socket Socket instance
         * @param id Object ID
         * @param callback Callback `(error: string | null, obj?: ioBroker.Object) => void`
         */
        this.commands.getObject = (
            socket: WebSocketClient,
            id: string,
            callback: (error: Error | undefined | string | null, obj?: ioBroker.Object) => void,
        ): void => {
            if (this._checkPermissions(socket, 'getObject', callback, id)) {
                try {
                    void this.adapter.getForeignObject(id, { user: socket._acl?.user }, (error, obj): void => {
                        // overload language from current instance
                        if (this.context.language && id === 'system.config' && obj?.common) {
                            (obj as ioBroker.SystemConfigObject).common.language = this.context.language;
                        }
                        SocketCommands._fixCallback(callback, error, obj);
                    });
                } catch (error) {
                    this.adapter.log.error(`[getObject] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION objects
         * Get all objects that are relevant for the web: all states and enums with rooms.
         * This is a non-admin version of "all objects" and will be overloaded in admin
         *
         * @param socket Socket instance
         * @param list Optional list of IDs
         * @param callback Callback `(error: string | null, objs?: Record<string, ioBroker.Object>) => void`
         */
        this.commands.getObjects = (
            socket: WebSocketClient,
            list: string[] | null,
            callback: (error: Error | undefined | string | null, objs?: Record<string, ioBroker.Object>) => void,
        ): void => {
            if (typeof list === 'function') {
                callback = list;
                list = null;
            }
            if (list?.length) {
                if (this._checkPermissions(socket, 'getObject', callback)) {
                    if (typeof callback === 'function') {
                        try {
                            this.adapter.getForeignObjects(list, { user: socket._acl?.user }, (error, objs) =>
                                SocketCommands._fixCallback(callback, error, objs),
                            );
                        } catch (error) {
                            this.adapter.log.error(`[getObjects] ERROR: ${error.toString()}`);
                            SocketCommands._fixCallback(callback, error);
                        }
                    } else {
                        this.adapter.log.warn('[getObjects] Invalid callback');
                    }
                }
            } else if (this._checkPermissions(socket, 'getObjects', callback)) {
                try {
                    if (typeof callback === 'function') {
                        this.adapter.getForeignObjects(
                            '*',
                            'state',
                            'rooms',
                            { user: socket._acl?.user },
                            async (error, states): Promise<void> => {
                                const result: Record<string, ioBroker.Object> = {};
                                try {
                                    const channels = await this.adapter.getForeignObjectsAsync('*', 'channel', null, {
                                        user: socket._acl?.user,
                                    });
                                    const devices = await this.adapter.getForeignObjectsAsync('*', 'device', null, {
                                        user: socket._acl?.user,
                                    });
                                    const enums = await this.adapter.getForeignObjectsAsync('*', 'enum', null, {
                                        user: socket._acl?.user,
                                    });
                                    const config = await this.adapter.getForeignObjectAsync('system.config', {
                                        user: socket._acl?.user,
                                    });
                                    Object.assign(result, states, channels, devices, enums);
                                    if (config) {
                                        result[config._id] = config;
                                    }
                                } catch (e) {
                                    this.adapter.log.error(`[getObjects] ERROR: ${e.toString()}`);
                                }
                                // overload language
                                if (this.context.language && result['system.config']?.common) {
                                    result['system.config'].common.language = this.context.language;
                                }

                                SocketCommands._fixCallback(callback, error, result);
                            },
                        );
                    } else {
                        this.adapter.log.warn('[getObjects] Invalid callback');
                    }
                } catch (error) {
                    this.adapter.log.error(`[getObjects] ERROR: ${error.toString()}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        /**
         * #DOCUMENTATION objects
         * Get all objects that are relevant for the web: all states and enums with rooms.
         *
         * @param socket - WebSocket client instance
         * @param callback - Callback function `(error: string | null, objects?: Record<string, ioBroker.Object>) => void`
         */
        this.commands.getAllObjects = (
            socket: WebSocketClient,
            callback: (error: null | undefined | Error | string, result?: Record<string, ioBroker.Object>) => void,
        ): void => {
            return this.commands.getObjects(socket, callback);
        };

        /**
         * #DOCUMENTATION objects
         * Subscribe to object changes by pattern. The events will come as 'objectChange' events to the socket.
         *
         * @param socket Socket instance
         * @param pattern Pattern like `system.adapter.*` or array of IDs like `['system.adapter.admin.0.memRss', 'system.adapter.admin.0.memHeapTotal']`
         * @param callback Callback `(error: string | null) => void`
         */
        this.commands.subscribeObjects = (
            socket: WebSocketClient,
            pattern: string | string[],
            callback: (error: Error | undefined | string | null) => void,
        ): void => {
            if (this._checkPermissions(socket, 'subscribeObjects', callback, pattern)) {
                try {
                    if (Array.isArray(pattern)) {
                        for (let p = 0; p < pattern.length; p++) {
                            this.subscribe(socket, 'objectChange', pattern[p]);
                        }
                    } else {
                        this.subscribe(socket, 'objectChange', pattern);
                    }
                    if (typeof callback === 'function') {
                        setImmediate(callback, null);
                    }
                } catch (error) {
                    if (typeof callback === 'function') {
                        setImmediate(callback, error);
                    }
                }
            }
        };

        /**
         * #DOCUMENTATION objects
         * Unsubscribe from object changes by pattern.
         *
         * @param socket Socket instance
         * @param pattern Pattern like `system.adapter.*` or array of IDs like `['system.adapter.admin.0.memRss', 'system.adapter.admin.0.memHeapTotal']`
         * @param callback Callback `(error: string | null) => void`
         */
        this.commands.unsubscribeObjects = (
            socket: WebSocketClient,
            pattern: string | string[],
            callback: (error: string | null | Error | undefined) => void,
        ): void => {
            if (this._checkPermissions(socket, 'unsubscribeObjects', callback, pattern)) {
                try {
                    if (Array.isArray(pattern)) {
                        for (let p = 0; p < pattern.length; p++) {
                            this.unsubscribe(socket, 'objectChange', pattern[p]);
                        }
                    } else {
                        this.unsubscribe(socket, 'objectChange', pattern);
                    }
                    if (typeof callback === 'function') {
                        setImmediate(callback, null);
                    }
                } catch (error) {
                    if (typeof callback === 'function') {
                        setImmediate(callback, error);
                    }
                }
            }
        };

        /**
         * #DOCUMENTATION objects
         * Get a view of objects. Make a query to the object database.
         *
         * @param socket Socket instance
         * @param design Design name, e.g., 'system' or other designs like `custom`, but it must exist object `_design/custom`. To 99,9% use `system`.
         * @param search Search name, object type, like `state`, `instance`, `adapter`, `host`, ...
         * @param params Parameters for the query, e.g., `{startkey: 'system.adapter.', endkey: 'system.adapter.\u9999', depth?: number}`
         * @param params.startkey Start key
         * @param params.endkey End key. If not provided the `startkey + '\u9999'` will be taken
         * @param params.depth If the depth is provided, only first level of objects will be returned for smaller size
         * @param callback Callback `(error: string | null, result?: { rows: Array<GetObjectViewItem> }) => void`
         */
        this.commands.getObjectView = (
            socket: WebSocketClient,
            design: string,
            search: string,
            params: { startkey?: string; endkey?: string; depth?: number },
            callback: (
                error: string | null | Error | undefined,
                result?: {
                    rows: {
                        id: string;
                        value: ioBroker.Object & {
                            virtual: boolean;
                            hasChildren: number;
                        };
                    }[];
                },
            ) => void,
        ): void => {
            if (typeof callback === 'function') {
                if (this._checkPermissions(socket, 'getObjectView', callback, search)) {
                    try {
                        if (params?.depth) {
                            // To save the bandwidth, the request can define root and depth. Default is depth 1.
                            this.adapter.getObjectView(
                                design,
                                search,
                                params,
                                { user: socket._acl?.user },
                                (err, result): void => {
                                    if (result?.rows?.length && result.rows[0].value?._id) {
                                        const rows: {
                                            id: string;
                                            value: {
                                                _id: string;
                                                common: Record<string, any>;
                                                type: string;
                                                virtual: boolean;
                                                hasChildren: number;
                                            };
                                        }[] = [];
                                        // filter rows
                                        const depth = params.depth || 1;
                                        let root = params.startkey || '';
                                        let rootWithoutDot: string;
                                        if (root) {
                                            if (!root.endsWith('.')) {
                                                rootWithoutDot = root;
                                                root += '.';
                                            } else {
                                                rootWithoutDot = root.substring(0, root.length - 1);
                                            }
                                        } else {
                                            rootWithoutDot = '';
                                        }

                                        const rootDepth = root.split('.').length;
                                        const virtualObjects: Record<
                                            string,
                                            {
                                                id: string;
                                                value: ioBroker.Object & {
                                                    virtual: boolean;
                                                    hasChildren: number;
                                                };
                                            }
                                        > = {};

                                        for (let r = 0; r < result.rows.length; r++) {
                                            const _id = result.rows[r].value._id;
                                            if (!root || _id.startsWith(root) || _id === rootWithoutDot) {
                                                const parts = _id.split('.');
                                                if (parts.length - rootDepth <= depth) {
                                                    rows.push(result.rows[r]);
                                                } else {
                                                    // create virtual objects to show that there are more objects
                                                    for (let d = depth; d < parts.length - rootDepth; d++) {
                                                        const id = parts.slice(0, rootDepth + d).join('.');
                                                        if (!virtualObjects[id]) {
                                                            virtualObjects[id] = {
                                                                id,
                                                                value: {
                                                                    _id: id,
                                                                    common: {} as ioBroker.ObjectCommon,
                                                                    native: {},
                                                                    type: 'folder',
                                                                    virtual: true,
                                                                    hasChildren: 1,
                                                                },
                                                            };
                                                            rows.push(virtualObjects[id]);
                                                        } else {
                                                            virtualObjects[id].value.hasChildren++;
                                                        }
                                                    }
                                                }
                                            }
                                        }

                                        result.rows = rows;
                                    }
                                    callback(err, result);
                                },
                            );
                        } else {
                            this.adapter.getObjectView(design, search, params, { user: socket._acl?.user }, callback);
                        }
                    } catch (error) {
                        this.adapter.log.error(`[getObjectView] ERROR: ${error.toString()}`);
                        SocketCommands._fixCallback(callback, error);
                    }
                }
            } else {
                this.adapter.log.error('Callback is not a function');
            }
        };

        /**
         * #DOCUMENTATION objects
         * Set an object.
         *
         * @param socket Socket instance
         * @param id Object ID
         * @param obj Object to set
         * @param callback Callback `(error: string | null) => void`
         */
        this.commands.setObject = (
            socket: WebSocketClient,
            id: string,
            obj: ioBroker.Object,
            callback: (error: string | null | Error | undefined) => void,
        ): void => {
            if (this._checkPermissions(socket, 'setObject', callback, id)) {
                const write = (toWrite: ioBroker.Object): void => {
                    try {
                        void this.adapter.setForeignObject(
                            id,
                            toWrite,
                            { user: socket._acl?.user },
                            (error, ...args): void => SocketCommands._fixCallback(callback, error, ...args),
                        );
                    } catch (error) {
                        this.adapter.log.error(`[setObject] ERROR: ${error.toString()}`);
                        SocketCommands._fixCallback(callback, error);
                    }
                };
                if (id?.startsWith('system.user.')) {
                    void this.#objectToWrite(socket, id, obj).then(write);
                } else {
                    write(obj);
                }
            }
        };

        /**
         * #DOCUMENTATION objects
         * Extend the existing object.
         *
         * @param socket Socket instance
         * @param id Object ID
         * @param obj New parts of the object, e.g., `{common: {name: 'new name'}}`
         * @param callback Callback `(error: string | null) => void`
         */
        this.commands.extendObject = (
            socket: WebSocketClient,
            id: string,
            obj: Partial<ioBroker.Object>,
            callback?: (error: string | null | Error | undefined) => void,
        ): void => {
            if (this._checkPermissions(socket, 'extendObject', callback, id)) {
                try {
                    this.adapter.extendForeignObject(id, obj, { user: socket._acl?.user }, (error, ...args) =>
                        SocketCommands._fixCallback(callback, error, ...args),
                    );
                } catch (error) {
                    this.adapter.log.error(`[extendObject] ERROR: ${error}`);
                    SocketCommands._fixCallback(callback, error);
                }
            }
        };

        // this function is overloaded in admin
        /**
         * #DOCUMENTATION objects
         * Delete an object. Only deletion of flot and fullcalendar objects is allowed
         *
         * @param socket Socket instance
         * @param id Object ID, like 'flot.0.myChart'
         * @param _options Options for deletion. Ignored
         * @param callback Callback `(error: string | null) => void`
         */
        this.commands.delObject = (
            socket: WebSocketClient,
            id: string,
            _options: any,
            callback: (error: string | null | Error | undefined) => void,
        ): void => {
            if (id.startsWith('flot.') || id.startsWith('fullcalendar.')) {
                if (this._checkPermissions(socket, 'delObject', callback, id)) {
                    try {
                        this.adapter.delForeignObject(id, { user: socket._acl?.user }, (error, ...args) =>
                            SocketCommands._fixCallback(callback, error, ...args),
                        );
                    } catch (error) {
                        this.adapter.log.error(`[delObject] ERROR: ${error.toString()}`);
                        SocketCommands._fixCallback(callback, error);
                    }
                }
            } else {
                SocketCommands._fixCallback(callback, SocketCommands.ERROR_PERMISSION);
            }
        };

        /**
         * #DOCUMENTATION commands
         * Client subscribes to specific instance's messages.
         * Client informs a specific instance about subscription on its messages.
         * After subscription, the socket will receive "im" messages from the desired instance
         * The target instance MUST acknowledge the subscription and return result
         *
         * @param socket Socket instance
         * @param targetInstance Instance name, e.g., 'cameras.0'
         * @param messageType Message type, e.g., 'startRecording/cam1'
         * @param data Optional data object, e.g., {width: 640, height: 480}
         * @param callback Callback `(error: string | null, result?:{ accepted: boolean; heartbeat?: number; error?: string; }) => void`
         */
        this.commands.clientSubscribe = (
            socket: WebSocketClient,
            targetInstance: string,
            messageType: string,
            data: any,
            callback: (
                error: string | null | Error | undefined,
                result?: { accepted: boolean; heartbeat?: number; error?: string },
            ) => void,
        ): void => {
            if (typeof data === 'function') {
                callback = data;
                data = null;
            }
            if (!this._checkPermissions(socket, 'clientSubscribe', callback, targetInstance)) {
                return;
            }
            if (!targetInstance.startsWith('system.adapter.')) {
                targetInstance = `system.adapter.${targetInstance}`;
            }
            const sid = socket.id;
            // GUI subscribes for messages from targetInstance
            this.#clientSubscribes[sid] ||= {};
            this.#clientSubscribes[sid][targetInstance] ||= [];
            if (!this.#clientSubscribes[sid][targetInstance].includes(messageType)) {
                this.#clientSubscribes[sid][targetInstance].push(messageType);
            }
            // inform instance about new subscription
            this.adapter.sendTo(
                targetInstance,
                'clientSubscribe',
                { type: messageType, sid, data },
                result => SocketCommands._fixCallback(callback, null, result),
                SocketCommands.sendOptionsOf(socket),
            );
        };

        /**
         * #DOCUMENTATION commands
         * Client unsubscribes from specific instance's messages.
         * The target instance MUST NOT acknowledge the un-subscription
         *
         * @param socket Socket instance
         * @param targetInstance Instance name, e.g., 'cameras.0'
         * @param messageType Message type, e.g., 'startRecording/cam1'
         * @param callback Callback `(error: string | null) => void`
         */
        this.commands.clientUnsubscribe = (
            socket: WebSocketClient,
            targetInstance: string,
            messageType: string,
            callback: (error: string | null | Error | undefined) => void,
        ): void => {
            if (!this._checkPermissions(socket, 'clientUnsubscribe', callback, targetInstance)) {
                return;
            }
            const sid = socket.id;
            if (!targetInstance.startsWith('system.adapter.')) {
                targetInstance = `system.adapter.${targetInstance}`;
            }

            // GUI unsubscribes for messages from targetInstance
            if (this.#clientSubscribes[sid]?.[targetInstance]) {
                const pos = this.#clientSubscribes[sid][targetInstance].indexOf(messageType);
                if (pos !== -1) {
                    this.#clientSubscribes[sid][targetInstance].splice(pos, 1);
                    // inform instance about unsubscription
                    this.adapter.sendTo(
                        targetInstance,
                        'clientUnsubscribe',
                        { type: [messageType], sid, reason: 'client' },
                        undefined,
                        SocketCommands.sendOptionsOf(socket),
                    );
                    SocketCommands._fixCallback(callback, null, true);
                    return;
                }
            }
            SocketCommands._fixCallback(callback, null, false);
        };

        /**
         * #DOCUMENTATION commands
         * Get the system configuration in a compact form to save bandwidth.
         *
         * @param socket - WebSocket client instance
         * @param callback - Callback function `(error: string | null, systemConfig?: { common: any; native?: { secret: string } }) => void`
         */
        this.commands.getCompactSystemConfig = (
            socket: WebSocketClient,
            callback: (
                error: string | null | Error | undefined,
                systemConfig?: { common: ioBroker.SystemConfigCommon; native?: { secret: string; vendor?: any } },
            ) => void,
        ): void => {
            if (this._checkPermissions(socket, 'getObject', callback)) {
                void this.adapter.getForeignObject('system.config', { user: socket._acl?.user }, (error, obj) => {
                    obj ||= {} as ioBroker.SystemConfigObject;
                    const secret = obj?.native?.secret;
                    const vendor = obj?.native?.vendor;
                    // @ts-expect-error to save the memory
                    delete obj.native;
                    if (secret) {
                        obj.native = { secret };
                    }
                    if (vendor) {
                        obj.native ||= {};
                        obj.native.vendor = vendor;
                    }
                    SocketCommands._fixCallback(callback, error, obj);
                });
            }
        };
    }

    /** Init all commands: common, objects, states, files */
    #initCommands(): void {
        this._initCommandsCommon();
        this._initCommandsObjects();
        this._initCommandsStates();
        this._initCommandsFiles();
    }

    /**
     * Tell every instance this socket had subscribed to that it is gone.
     *
     * Carries the user of the connection like the explicit `clientUnsubscribe` does: an instance that
     * keeps something per user - a recording, a session, a pending request - learns whose it was,
     * instead of only which socket id disappeared.
     *
     * @param socket the socket that went away
     */
    #informAboutDisconnect(socket: WebSocketClient): void {
        const socketId = socket.id;
        // say to all instances that this socket was disconnected
        if (this.#clientSubscribes[socketId]) {
            const options = SocketCommands.sendOptionsOf(socket);
            Object.keys(this.#clientSubscribes[socketId]).forEach(targetInstance => {
                this.adapter.sendTo(
                    targetInstance,
                    'clientUnsubscribe',
                    {
                        type: this.#clientSubscribes[socketId][targetInstance],
                        sid: socketId,
                        reason: 'disconnect',
                    },
                    undefined,
                    options,
                );
            });
            delete this.#clientSubscribes[socketId];
        }
    }

    /**
     * Execute a command of a client. An error of the command is logged.
     *
     * @param socket Socket instance
     * @param command Name of the command
     * @param args Arguments of the client, the last one may be the callback
     */
    #execute(socket: WebSocketClient, command: string, args: any[]): void {
        try {
            // The socket is open, but nobody is logged in: it waits for an access token
            if (socket._secure && !socket._acl?.user && !SocketCommands.COMMANDS_WITHOUT_LOGIN.includes(command)) {
                this.adapter.log.debug(`Command ${command} from ${socket.id} was not executed without a login`);
                const callback = args[args.length - 1];
                if (typeof callback === 'function') {
                    callback(
                        command === 'sendToHost'
                            ? { error: SocketCommands.ERROR_PERMISSION }
                            : SocketCommands.ERROR_PERMISSION,
                    );
                } else {
                    socket.emit(SocketCommands.ERROR_PERMISSION, { command });
                }
                return;
            }
            this.commands[command](socket, ...args);
        } catch (error) {
            this.adapter.log.warn(`Cannot execute command ${command} of ${socket.id}: ${error}`);
        }
    }

    applyCommands(socket: WebSocketClient): void {
        Object.keys(this.commands).forEach(command =>
            socket.on(command, (...args): void => {
                // Check if the authentication is still valid. Announcing a new access token is the only way
                // to make an expired session valid again, so that command must pass the check - otherwise
                // a client whose token has expired could never recover without reloading the page.
                if (SocketCommands.COMMANDS_WITHOUT_SESSION_CHECK.includes(command) || this.#updateSession(socket)) {
                    this.#execute(socket, command, args);
                } else {
                    this.adapter.log.debug(
                        `Command ${command} from ${socket.id} was not executed due to expired session`,
                    );
                }
            }),
        );
    }

    disableEventThreshold(): void {
        // could be overloaded
    }

    destroy(): void {
        // could be overloaded
    }
}
