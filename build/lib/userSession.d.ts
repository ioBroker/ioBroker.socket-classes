/**
 * A mark of the current password of a user, made of the salted hash in `common.password`: every new password gives
 * another one. `@iobroker/webserver` stores it in the sessions, so it must be calculated here in the same way.
 *
 * @param password `common.password` of the user, the salted hash
 */
export declare function getPasswordMark(password: string | undefined): string;
/** Checks that the user of a session was not disabled or deleted and did not get a new password since the login */
export declare class UserSessionCheck {
    #private;
    private constructor();
    /**
     * The check of an adapter. The sockets and their commands share it.
     *
     * @param adapter ioBroker adapter
     */
    static get(adapter: ioBroker.Adapter): UserSessionCheck;
    /**
     * Check if a session of the user is still valid. Rejects if the database does not answer.
     *
     * @param user name or ID of the user
     * @param passwordMark mark of the password at the login. A session of an older version has none, then only the user
     *   is checked.
     * @returns the current mark of the password, or null if the session is not valid anymore
     */
    check(user: string, passwordMark?: string): Promise<string | null>;
    /**
     * Check the session a socket was authenticated with, and remember it for {@link isSocketValid}
     *
     * @param socket Socket instance
     * @param user name or ID of the user
     * @param passwordMark mark of the password at the login
     * @returns false if the session is not valid anymore or cannot be checked
     */
    authenticate(socket: object, user: string, passwordMark?: string): Promise<boolean>;
    /**
     * Check if the session of an open socket is still valid. If the database does not answer, it stays valid.
     *
     * @param socket Socket instance
     */
    isSocketValid(socket: object): Promise<boolean>;
}
