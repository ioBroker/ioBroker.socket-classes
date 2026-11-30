// Originally taken from here: https://github.com/jfromaniello/passport.socketio/blob/master/lib/index.js
// Copyright Licensed under the MIT-License. 2012-2013 José F. Romaniello.

import type { IncomingMessage } from 'node:http';
import type * as express from 'express';
import type * as passport from 'passport';
import type { InternalStorageToken } from '../types';

interface AuthRequest {
    signedCookies?: Record<string, string>;
    cookies?: Record<string, string>;
    headers: {
        cookie: string;
    };
}

export interface PassportHttpRequest extends IncomingMessage {
    headers: {
        cookie: string;
        authentication?: string;
    };
    query: Record<string, string>;
    cookie: Record<string, string> | undefined;
    sessionID?: string;
    user: { logged_in: boolean; user?: string };
}

export interface Store {
    get: (
        sessionId: string,
        cb: (
            err: Error,
            session: {
                cookie: {
                    originalMaxAge: number;
                    expires: string;
                    httpOnly: boolean;
                    path: string;
                };
                passport: {
                    user: string;
                };
            },
        ) => void,
    ) => void;
    set: (
        sessionId: string,
        ttl:
            | number
            | {
                  cookie: {
                      originalMaxAge: number;
                      expires: string;
                      httpOnly: boolean;
                  };
                  passport: {
                      user: string;
                  };
              },
        session?: {
            cookie: {
                originalMaxAge: number;
                expires: string;
                httpOnly: boolean;
            };
            passport: {
                user: string;
            };
        },
    ) => void;
}

function parseCookie(
    auth: {
        cookieParser: (
            secret: string | undefined | string[],
            options?: { decode?(val: string): string },
        ) => express.RequestHandler;
        secret?: string;
    },
    cookieHeader: string,
): Record<string, string> | undefined {
    const cookieParser = auth.cookieParser(auth.secret);
    // Simulate header
    const req: AuthRequest = {
        headers: {
            cookie: cookieHeader,
        },
    };

    let result: Record<string, string> | undefined;

    void cookieParser(req as express.Request, {} as express.Response, (err: string): void => {
        if (err) {
            throw new Error(err);
        }
        result = req.signedCookies || req.cookies;
    });

    return result;
}

/**
 * Decode a query string component the way a URL query is meant to be read: '+' becomes a
 * space and percent escapes are resolved. A malformed percent sequence is kept verbatim
 * instead of throwing, so a broken query can never crash the upgrade handler.
 */
function decodeQueryComponent(value: string): string {
    try {
        return decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
        return value;
    }
}

function getQuery(url: string | undefined): Record<string, string> {
    const query = (url || '').split('?')[1] || '';
    const result: Record<string, string> = {};
    for (const part of query.split('&')) {
        if (!part) {
            continue;
        }
        // Split on the first '=' only and decode both sides. Splitting on every '=' would
        // drop everything after a '=' inside the value (e.g. base64 padding), and without
        // decoding an url-encoded credential would be compared in its encoded form and
        // rejected, so a user or password containing & = # % + or whitespace could not be
        // authenticated at all.
        const eq = part.indexOf('=');
        const rawKey = eq === -1 ? part : part.slice(0, eq);
        const rawValue = eq === -1 ? '' : part.slice(eq + 1);
        result[decodeQueryComponent(rawKey)] = decodeQueryComponent(rawValue);
    }
    return result;
}

export interface AuthOptions {
    passport: passport.PassportStatic;
    cookieParser: (
        secret: string | string[] | undefined,
        options?: { decode?(val: string): string },
    ) => express.RequestHandler;
    checkUser?: (
        user: string,
        pass: string,
        cb: (error: Error | null, result?: { logged_in: boolean; user?: string }) => void,
    ) => void;
    fail: (data: PassportHttpRequest, message: string, critical: boolean, accept: (err: boolean) => void) => void;
    success: (data: PassportHttpRequest, accept: (err: boolean) => void) => void;
    secret?: string;
    store?: Store;
    userProperty?: string;
    noBasicAuth?: boolean;
}

/**
 * Try every supported authentication of an upgrade request and answer it through `auth.success` or `auth.fail`.
 * Never call this directly, use `authorize()`, which catches what this throws.
 */
function authenticate(auth: AuthOptions, extendedReq: PassportHttpRequest, accept: (err: boolean) => void): void {
    extendedReq.query = getQuery(extendedReq.url);

    // Authentication with user, password in a query
    if (auth.checkUser && extendedReq.query.user && extendedReq.query.pass) {
        return auth.checkUser(
            extendedReq.query.user,
            extendedReq.query.pass,
            (error: Error | null, result?: { logged_in: boolean; user?: string }) => {
                if (error) {
                    return auth.fail(extendedReq, 'Cannot check user', false, accept);
                }
                if (!result) {
                    return auth.fail(extendedReq, 'User not found', false, accept);
                }
                if (!result.logged_in) {
                    return auth.fail(extendedReq, 'Wrong user or password', false, accept);
                }

                // `checkUser` knows the ID of the user, the query may hold the display name
                extendedReq.user = { logged_in: true, user: result.user || extendedReq.query.user };
                auth.success(extendedReq, accept);
            },
        );
    }

    extendedReq.cookie = parseCookie(auth, extendedReq.headers.cookie || '');
    if (extendedReq.cookie && extendedReq.headers.cookie) {
        extendedReq.sessionID = extendedReq.cookie['connect.sid'] || '';

        const accessToken = extendedReq.headers.cookie.split(';').find(c => c.trim().startsWith('access_token='));

        // Authentication with access token in cookies
        if (accessToken) {
            void auth.store?.get(`a:${accessToken.split('=')[1]}`, (err: Error, token: any): void => {
                const tokenData = token as InternalStorageToken;

                if (err) {
                    return auth.fail(extendedReq, `Error in session store:\n${err.message}`, true, accept);
                }
                if (!tokenData?.user) {
                    return auth.fail(extendedReq, 'No session found', false, accept);
                }
                // extendedReq.user
                extendedReq.user = { logged_in: true, user: tokenData.user };
                auth.success(extendedReq, accept);
            });
            return;
        }
    }

    // Authentication with access token in a query
    if (extendedReq.query.token) {
        void auth.store?.get(`a:${extendedReq.query.token}`, (err: Error, token: any): void => {
            const tokenData = token as InternalStorageToken;

            if (err) {
                return auth.fail(extendedReq, `Error in session store:\n${err.message}`, true, accept);
            }
            if (!tokenData?.user) {
                return auth.fail(extendedReq, 'No session found', false, accept);
            }
            // extendedReq.user
            extendedReq.user = { logged_in: true, user: tokenData.user };
            auth.success(extendedReq, accept);
        });
        return;
    }

    // Authentication with access token as Bearer token
    if (extendedReq.headers.authentication?.startsWith('Bearer ')) {
        void auth.store?.get(`a:${extendedReq.headers.authentication.substring(7)}`, (err: Error, token: any): void => {
            const tokenData = token as InternalStorageToken;

            if (err) {
                return auth.fail(extendedReq, `Error in session store:\n${err.message}`, true, accept);
            }
            if (!tokenData?.user) {
                return auth.fail(extendedReq, 'No session found', false, accept);
            }
            // extendedReq.user
            extendedReq.user = { logged_in: true, user: tokenData.user };
            auth.success(extendedReq, accept);
        });
        return;
    }

    // Basic authentication
    if (auth.checkUser && !auth.noBasicAuth && extendedReq.headers.authentication?.startsWith('Basic ')) {
        // extract username and password
        const parts = Buffer.from(extendedReq.headers.authentication.substring(6), 'base64')
            .toString('utf-8')
            .split(':');
        const username = parts.shift();
        const password = parts.join(':');
        if (auth.checkUser && password && username) {
            return auth.checkUser(
                username,
                password,
                (error: Error | null, result?: { logged_in: boolean; user?: string }) => {
                    if (error) {
                        return auth.fail(extendedReq, 'Cannot check user', false, accept);
                    }
                    if (!result) {
                        return auth.fail(extendedReq, 'User not found', false, accept);
                    }
                    if (!result.logged_in) {
                        return auth.fail(extendedReq, 'Wrong user or password', false, accept);
                    }

                    // `checkUser` knows the ID of the user, the header may hold the display name
                    extendedReq.user = { logged_in: true, user: result.user || username };
                    auth.success(extendedReq, accept);
                },
            );
        }
    }

    extendedReq.user = {
        logged_in: false,
    };

    // sessionID is only assigned inside the cookie branch above, so a request
    // without a cookie header reaches this point with it still undefined. The
    // session store rejects that with a thrown error instead of a callback,
    // which takes down the upgrade handler of the whole adapter.
    if (!extendedReq.sessionID) {
        return auth.fail(extendedReq, 'No session id', false, accept);
    }

    auth.store?.get(
        extendedReq.sessionID,
        (
            err: Error,
            session: {
                cookie: {
                    originalMaxAge: number;
                    expires: string;
                    httpOnly: boolean;
                    path: string;
                };
                passport: {
                    user: string;
                };
            },
        ): void => {
            // session looks like:
            // {
            //     cookie: {
            //         originalMaxAge: 5999991,
            //         expires: '2025-02-07T17:15:06.466Z',
            //         httpOnly: true,
            //         path: '/',
            //     },
            //     passport: {
            //         user: 'admin',
            //     },
            // };

            if (err) {
                return auth.fail(extendedReq, `Error in session store:\n${err.message}`, true, accept);
            }
            if (!session) {
                return auth.fail(extendedReq, 'No session found', false, accept);
            }
            if (!session.passport) {
                return auth.fail(extendedReq, 'Passport was not initialized', true, accept);
            }

            const userKey = session.passport.user;

            if (!userKey) {
                return auth.fail(
                    extendedReq,
                    'User not authorized through passport. (User Property not found)',
                    false,
                    accept,
                );
            }

            // extendedReq.user
            extendedReq.user = session.passport as { logged_in: boolean; user?: string };
            extendedReq.user.logged_in = true;
            auth.success(extendedReq, accept);
        },
    );
}

export function authorize(auth: AuthOptions): (req: IncomingMessage, accept: (err: boolean) => void) => void {
    if (!auth.passport) {
        throw new Error("passport is required to use require('passport'), please install passport");
    }

    if (!auth.cookieParser) {
        throw new Error(
            "cookieParser is required use require('cookie-parser'), connect.cookieParser or express.cookieParser",
        );
    }

    return function (req: IncomingMessage, accept: (err: boolean) => void): void {
        const extendedReq = req as PassportHttpRequest;

        // The websocket server calls this from its synchronous `verifyClient` hook and does not catch
        // anything, so a throw in here does not just fail one connection, it takes the adapter down.
        // Answer every request exactly once and turn an unexpected error into a normal rejection.
        let answered = false;
        const answerOnce = (err: boolean): void => {
            if (answered) {
                return;
            }
            answered = true;
            accept(err);
        };

        try {
            authenticate(auth, extendedReq, answerOnce);
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            try {
                auth.fail(extendedReq, `Error in authorization:\n${message}`, true, answerOnce);
            } catch {
                // even the failure handler gave up, just reject the connection
                answerOnce(false);
            }
        }
    };
}
