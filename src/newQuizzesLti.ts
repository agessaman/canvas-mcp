import axios from 'axios';
import { CanvasClient } from './canvasClient.js';

/**
 * New Quizzes item banks — the pools a New Quiz draws random questions from —
 * and quiz edits the public API refuses (stimuli and attaching questions to
 * them; see quizSession).
 *
 * THIS FILE TALKS TO A PRIVATE INSTRUCTURE API. Nothing here is documented or
 * versioned, and it is quarantined from CanvasClient for that reason: a break
 * in Instructure's quiz service must not be able to take the rest of the server
 * with it.
 *
 * The banks are NOT in Canvas. `ItemBanksController#show` renders an empty
 * `<div id="ams_container">` and hands the browser an LTI launch; the data
 * lives on `quiz-api-<region>-prod.instructure.com`, a host the public Canvas
 * API never names. So there is no `/api/v1` or `/api/quiz/v1` route to call —
 * reaching a bank means replaying, headlessly, the same launch the browser does:
 *
 *   0. GET /api/v1/courses/:id/external_tools     -> the Quizzes 2 tool, whose
 *      url gives the quiz-lti host (and therefore the region — do NOT hardcode
 *      `iad-prod`, other instances differ).
 *   1. GET /login/session_token?return_to=<banks page>, then follow the
 *      redirects with a cookie jar. The page embeds `ENV.NEW_QUIZZES`, which is
 *      Canvas's OWN signed LTI launch: 64 params plus an HMAC it computed with
 *      the tool's shared secret. Nothing is forged here; the signature is
 *      Canvas's, which is the only reason this is possible at all.
 *   2. POST /api/v1/jwts with workflows[]=new_quizzes_native_launch -> a Canvas
 *      JWT scoped to the launch.
 *   3. POST <quiz-lti>/api/native/launch with that JWT and the signed params
 *      -> an access_token for quiz-lti.
 *   4. GET <quiz-lti>/api/sdk_tokens/banks.build with that access_token -> the
 *      bearer quiz-api accepts, plus `host` (use it; don't derive the quiz-api
 *      hostname by string surgery when the server will tell you).
 *
 * Every token stays in memory. None is logged, and CANVAS_API_TOKEN is never
 * sent to a quiz-* host.
 *
 * QUIRK, and it costs an hour if you miss it: quiz-api wants
 * `Authorization: <token>` with NO `Bearer ` prefix. With the prefix it answers
 * 401 `JWT::DecodeError: Invalid segment encoding`, which reads like a bad
 * token rather than a bad header.
 *
 * Verified end to end against a live instance on 2026-09-17.
 */

// The sdk token's own `exp` is ~24h out, but it is re-minted cheaply, so retire
// it early rather than racing the clock on a long-running server.
const EXPIRY_SKEW_MS = 5 * 60 * 1000;

// Bound on redirect-following while rendering the banks page, so a redirect
// loop can't spin forever.
const MAX_REDIRECTS = 10;

interface BankSession {
  quizApiBase: string;   // full origin, e.g. https://x.quiz-api-iad-prod.instructure.com
  token: string;
  expiresAt: number;     // ms epoch
  courseUuid: string;    // the launch context's uuid, for shared_banks queries
}

interface QuizSession {
  quizApiBase: string;
  token: string;
  expiresAt: number;
  quizId: string;        // the quiz's quiz-api id, not its Canvas assignment ID
}

interface GradingSession {
  quizApiBase: string;
  token: string;
  quizSessionId: string; // quiz-api's id for this one attempt
  attempt: number;       // 1-based, counting submitted attempts
  attemptCount: number;
}

/** One attempt's quiz-api session, scoped for grading. Paths are relative to /api/quiz_sessions/:id. */
export interface GradingHandle {
  attempt: number;
  attemptCount: number;
  quizSessionId: string;
  getAll<T>(subpath: string): Promise<T[]>;
  post<T>(subpath: string, body: any): Promise<T>;
}

interface ToolHosts {
  toolId: string;
  quizLtiBase: string;
}

export class NewQuizzesLtiClient {
  private hosts = new Map<string, ToolHosts>();
  private sessions = new Map<string, BankSession>();
  private quizSessions = new Map<string, QuizSession>();
  private interactionTypes?: Promise<any[]>;

  constructor(
    private canvas: CanvasClient,
    private baseUrl: string,
    private apiToken: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  // --- step 0: which tool, and therefore which region's quiz-lti host ---
  private async resolveHosts(courseId: string): Promise<ToolHosts> {
    const cached = this.hosts.get(courseId);
    if (cached) return cached;

    const tools: any[] = await this.canvas.fetchAllPages(
      `/api/v1/courses/${courseId}/external_tools`,
      { per_page: 100, include_parents: true },
    );
    const urlOf = (url: any) => { try { return new URL(String(url)); } catch { return undefined; } };
    const tool = tools.find(t => urlOf(t.url)?.host.includes('quiz-lti'));
    if (!tool) {
      throw new Error(
        `Course ${courseId} has no Quizzes 2 (New Quizzes) LTI tool installed, so it has no item banks to read. `
        + `Item banks are reached through that tool's launch; without it there is no endpoint to call.`
      );
    }
    // The tool's own origin, scheme included — not `https://` + host. Canvas
    // reports the scheme it will actually launch with, and assuming https makes
    // the client unusable against any instance that does not use it.
    const resolved = { toolId: String(tool.id), quizLtiBase: urlOf(tool.url)!.origin };
    this.hosts.set(courseId, resolved);
    return resolved;
  }

  // --- step 1: render a New Quizzes page as the user and lift Canvas's signed launch ---
  //
  // The banks page launches the item-bank workflow; a quiz's assignment page
  // launches the build workflow for that one quiz. Same ENV.NEW_QUIZZES blob.
  //
  // Deliberately NOT routed through CanvasClient: a session_token is single-use,
  // and CanvasClient caches GETs. Serving a spent token from cache would fail in
  // a way that looks like a permissions problem.
  private async signedLaunch(pagePath: string): Promise<{ params: any; signature: string }> {
    const returnTo = `${this.baseUrl}${pagePath}`;
    const res = await axios.get(`${this.baseUrl}/login/session_token`, {
      params: { return_to: returnTo },
      headers: { Authorization: `Bearer ${this.apiToken}` },
    });
    const sessionUrl: string | undefined = res.data?.session_url;
    if (!sessionUrl) {
      throw new Error('Canvas did not return a session_url for the New Quizzes page.');
    }

    // A small cookie jar: Canvas sets canvas_session on the way in, and the
    // final page only renders for a request that carries it.
    //
    // The jar is bound to Canvas's own origin and the chase refuses to leave
    // it. A session cookie is a live credential for the user's Canvas account,
    // and a redirect is attacker-influenceable in a way the original URL is
    // not — following one off-origin would hand that cookie to whoever the
    // Location header named.
    const canvasOrigin = new URL(this.baseUrl).origin;
    const jar = new Map<string, string>();
    const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    let url = sessionUrl;
    let html: string | undefined;
    for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
      if (new URL(url).origin !== canvasOrigin) {
        throw new Error(
          `Opening the New Quizzes page redirected off Canvas, to ${new URL(url).origin}. Refusing to follow it: `
          + `the request carries a Canvas session cookie.`
        );
      }
      const page = await fetch(url, {
        redirect: 'manual',
        headers: { Cookie: cookieHeader(), Accept: 'text/html' },
      });
      for (const raw of page.headers.getSetCookie?.() ?? []) {
        const [pair] = raw.split(';');
        const eq = pair.indexOf('=');
        if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
      if (page.status >= 300 && page.status < 400) {
        const location = page.headers.get('location');
        if (!location) throw new Error(`Canvas redirected to nowhere while opening the New Quizzes page (${page.status}).`);
        url = new URL(location, url).toString();
        continue;
      }
      if (!page.ok) {
        throw new Error(`Canvas returned ${page.status} for the New Quizzes page (${url.split('?')[0]}).`);
      }
      html = await page.text();
      break;
    }
    if (html === undefined) {
      throw new Error(`The item banks page kept redirecting (more than ${MAX_REDIRECTS} hops) and never rendered.`);
    }

    const match = html.match(/"NEW_QUIZZES":\s*(\{.*?"launchType":"[^"]*"\})/s);
    if (!match) {
      throw new Error(
        'The Canvas New Quizzes page did not carry a New Quizzes launch (ENV.NEW_QUIZZES). This is the private '
        + 'surface these tools depend on; Canvas may have changed it, or this account may not have New Quizzes enabled.'
      );
    }
    const parsed = JSON.parse(match[1]);
    if (!parsed?.params || !parsed?.signature) {
      throw new Error('The New Quizzes launch on the New Quizzes page was missing its params or signature.');
    }
    return { params: parsed.params, signature: parsed.signature };
  }

  // --- step 2: the root account, which the JWT is scoped to ---
  private async rootAccountId(courseId: string): Promise<string> {
    const course: any = await this.canvas.get(`/api/v1/courses/${courseId}`, { 'include[]': 'account' });
    const account = course?.account;
    // A sub-account names its root; a root account's own root_account_id is null.
    const id = account?.root_account_id ?? account?.id ?? course?.root_account_id;
    if (id === undefined || id === null) {
      throw new Error(`Could not determine the root account for course ${courseId}, which the New Quizzes launch needs.`);
    }
    return String(id);
  }

  // --- steps 1-3: the launch both workflows start from ---
  private async nativeLaunch(courseId: string, pagePath: string): Promise<{ quizLtiBase: string; native: any }> {
    const { quizLtiBase } = await this.resolveHosts(courseId);
    const [launch, rootId] = await Promise.all([
      this.signedLaunch(pagePath),
      this.rootAccountId(courseId),
    ]);

    // Canvas signs this JWT itself; it is only good for the native launch below.
    const jwt = await axios.post(`${this.baseUrl}/api/v1/jwts`, null, {
      params: {
        canvas_audience: false,
        'workflows[]': 'new_quizzes_native_launch',
        context_id: rootId,
        context_type: 'account',
      },
      headers: { Authorization: `Bearer ${this.apiToken}` },
    }).catch((e: any) => { throw this.normalise(e, 'minting the New Quizzes launch JWT'); });

    const native = await axios.post(
      `${quizLtiBase}/api/native/launch`,
      { params: launch.params, signature: launch.signature },
      { headers: { Authorization: `Bearer ${jwt.data.token}`, 'Content-Type': 'application/json' } },
    ).catch((e: any) => { throw this.normalise(e, 'launching the New Quizzes tool'); });

    return { quizLtiBase, native: native.data };
  }

  // Prefer the exp the token itself carries over anything assumed.
  private tokenExpiry(token: string): number {
    try {
      const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString());
      if (typeof payload?.exp === 'number') return payload.exp * 1000;
    } catch { /* keep the conservative default */ }
    return Date.now() + 60 * 60 * 1000;
  }

  // --- step 4 (banks): the banks.build token, cached per course ---
  private async session(courseId: string, force = false): Promise<BankSession> {
    const cached = this.sessions.get(courseId);
    if (!force && cached && cached.expiresAt - EXPIRY_SKEW_MS > Date.now()) return cached;

    const { toolId } = await this.resolveHosts(courseId);
    const { quizLtiBase, native } = await this.nativeLaunch(courseId, `/courses/${courseId}/banks/${toolId}`);

    const sdk = await axios.get(`${quizLtiBase}/api/sdk_tokens/banks.build`, {
      headers: { Authorization: `Bearer ${native.access_token}`, Accept: 'application/json' },
    }).catch((e: any) => { throw this.normalise(e, 'exchanging the launch for an item bank token'); });

    if (!sdk.data?.token || !sdk.data?.host) {
      throw new Error('The New Quizzes launch returned no item bank token; the private API may have changed.');
    }

    const session: BankSession = {
      quizApiBase: String(sdk.data.host).replace(/\/$/, ''),
      token: sdk.data.token,
      expiresAt: this.tokenExpiry(sdk.data.token),
      courseUuid: native?.item_banks_scope?.uuid ?? '',
    };
    this.sessions.set(courseId, session);
    return session;
  }

  /**
   * Step 4 (one quiz): the quiz.build token the quiz editor itself uses.
   *
   * The banks.build token cannot be re-scoped (quiz-lti answers InvalidScope),
   * so this replays the launch from the quiz's own assignment page. That launch
   * names the quiz's quiz-lti id (entry_path.resourceId); quiz-lti then hands
   * back a token scoped to that quiz plus its quiz-api id, which differs from
   * both the Canvas assignment ID and the quiz-lti one. quiz_entry IDs on
   * quiz-api ARE the item IDs the public /api/quiz/v1 API reports.
   *
   * Verified live 2026-10-27 on assignment 371872 (quiz-lti 945, quiz-api 926).
   */
  private async quizSession(courseId: string, assignmentId: string, force = false): Promise<QuizSession> {
    const key = `${courseId}:${assignmentId}`;
    const cached = this.quizSessions.get(key);
    if (!force && cached && cached.expiresAt - EXPIRY_SKEW_MS > Date.now()) return cached;

    const { quizLtiBase, native } = await this.nativeLaunch(courseId, `/courses/${courseId}/assignments/${assignmentId}`);
    const resourceId = native?.entry_path?.resourceId;
    if (resourceId === undefined || resourceId === null) {
      throw new Error(
        `Assignment ${assignmentId} did not launch as a New Quiz (no quiz in the launch's entry_path). Check that `
        + `it is a New Quiz in course ${courseId}, not a Classic quiz or an ordinary assignment.`
      );
    }

    const res = await axios.get(`${quizLtiBase}/api/assignments/${resourceId}`, {
      params: { scope: 'quiz.build', launch_token: native.launch_token },
      headers: { Authorization: `Bearer ${native.access_token}`, Accept: 'application/json' },
    }).catch((e: any) => { throw this.normalise(e, 'exchanging the launch for a quiz edit token'); });

    const data = res.data;
    if (!data?.token || !data?.host || data?.quiz_api_quiz_id == null) {
      throw new Error('The New Quizzes launch returned no quiz edit token; the private API may have changed.');
    }

    const session: QuizSession = {
      quizApiBase: String(data.host).replace(/\/$/, ''),
      token: data.token,
      expiresAt: this.tokenExpiry(data.token),
      quizId: String(data.quiz_api_quiz_id),
    };
    this.quizSessions.set(key, session);
    return session;
  }

  /** Drop cached launches and tokens. Used by refresh-canvas-data. */
  clearSessions(): number {
    const dropped = this.sessions.size + this.quizSessions.size;
    this.sessions.clear();
    this.quizSessions.clear();
    this.hosts.clear();
    this.interactionTypes = undefined;
    return dropped;
  }

  // --- quiz-api requests ---
  //
  // One retry on 401 and no more: the sdk token expiring mid-call is ordinary,
  // but a token that is refused twice is a real failure and must surface as one
  // rather than becoming a relaunch loop against a private service.
  private async request<T>(
    sessionFor: (force: boolean) => Promise<{ quizApiBase: string; token: string }>,
    method: 'get' | 'post' | 'patch' | 'delete',
    path: string,
    body?: any,
    params?: any,
  ): Promise<{ data: T; headers: any }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const session = await sessionFor(attempt > 0);
      try {
        const res = await axios.request({
          method,
          url: `${session.quizApiBase}${path}`,
          data: body,
          params,
          // No "Bearer" — quiz-api reads the raw JWT. See the file header.
          headers: {
            Authorization: session.token,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
        });
        return { data: res.data as T, headers: res.headers };
      } catch (error: any) {
        if (error?.response?.status === 401 && attempt === 0) continue;
        throw this.normalise(error, `${method.toUpperCase()} ${path}`);
      }
    }
    /* c8 ignore next */
    throw new Error('Unreachable: quiz-api request retry exhausted');
  }

  async get<T>(courseId: string, path: string, params?: any): Promise<T> {
    return (await this.request<T>(force => this.session(courseId, force), 'get', path, undefined, params)).data;
  }

  async post<T>(courseId: string, path: string, body: any): Promise<T> {
    return (await this.request<T>(force => this.session(courseId, force), 'post', path, body)).data;
  }

  async patch<T>(courseId: string, path: string, body: any): Promise<T> {
    return (await this.request<T>(force => this.session(courseId, force), 'patch', path, body)).data;
  }

  async delete<T>(courseId: string, path: string): Promise<T> {
    return (await this.request<T>(force => this.session(courseId, force), 'delete', path)).data;
  }

  /**
   * A collection page plus the `total` header quiz-api sends. The count is the
   * whole collection's, not the page's, which is the only way to tell a caller
   * whether there is more without walking every page.
   */
  async getPage<T>(courseId: string, path: string, params?: any): Promise<{ items: T[]; total?: number }> {
    const { data, headers } = await this.request<T[]>(force => this.session(courseId, force), 'get', path, undefined, params);
    const total = Number(headers?.total);
    return { items: data, total: Number.isFinite(total) ? total : undefined };
  }

  /**
   * A request against one quiz on quiz-api, with the quiz.build token for it.
   * `subpath` is relative to /api/quizzes/:quizApiId, e.g. "/quiz_entries".
   */
  async quiz<T>(
    courseId: string,
    assignmentId: string,
    method: 'get' | 'post' | 'patch' | 'delete',
    subpath: string,
    body?: any,
  ): Promise<T> {
    // The quiz-api id is fixed for the quiz, so a re-minted token doesn't move it.
    const { quizId } = await this.quizSession(courseId, assignmentId);
    const { data } = await this.request<T>(
      force => this.quizSession(courseId, assignmentId, force),
      method,
      `/api/quizzes/${quizId}${subpath}`,
      body,
    );
    return data;
  }

  /**
   * One student's attempt, with the quiz_session.grade token SpeedGrader uses.
   *
   * The token does not come from sdk_tokens (InvalidScope for every scope) or
   * from the SpeedGrader launch itself. The Grade view asks quiz-lti for it at
   * GET /api/participant_sessions/:id/grade, and the ordinary assignment launch
   * is enough to make that call. A participant session is one attempt; the
   * participant list maps Canvas user IDs to them.
   *
   * With it, quiz-api serves GET /api/quiz_sessions/:id/results (a version per
   * regrade, oldest first), GET .../results/:resultId/session_item_results (one
   * row per question), and POST /api/quiz_sessions/:id/results with
   * { results: [every row], fudge_points }, which stores a new manual_grading
   * version and passes the score back to the Canvas gradebook.
   *
   * Verified live 2026-12-14 on a Test Student attempt, assignment 371876.
   */
  async grading(courseId: string, assignmentId: string, userId: string, attempt?: number): Promise<GradingHandle> {
    let session = await this.gradingSession(courseId, assignmentId, userId, attempt);
    const sessionFor = async (force: boolean) => {
      if (force) session = await this.gradingSession(courseId, assignmentId, userId, attempt);
      return session;
    };
    const base = `/api/quiz_sessions/${session.quizSessionId}`;
    return {
      attempt: session.attempt,
      attemptCount: session.attemptCount,
      quizSessionId: session.quizSessionId,
      getAll: async <T>(subpath: string) => {
        // The Grade view pages through these. Follow rel="next" rather than
        // guess a page size the service may not honor.
        const out: T[] = [];
        let path: string | undefined = `${base}${subpath}`;
        for (let page = 0; path && page < 50; page++) {
          const res: { data: T[]; headers: any } = await this.request<T[]>(sessionFor, 'get', path);
          out.push(...(Array.isArray(res.data) ? res.data : []));
          const next: string | undefined = /<([^>]+)>;\s*rel="next"/.exec(String(res.headers?.link ?? ''))?.[1];
          const nextUrl: URL | undefined = next ? new URL(next, session.quizApiBase) : undefined;
          path = nextUrl ? `${nextUrl.pathname}${nextUrl.search}` : undefined;
        }
        return out;
      },
      post: async <T>(subpath: string, body: any) =>
        (await this.request<T>(sessionFor, 'post', `${base}${subpath}`, body)).data,
    };
  }

  private async gradingSession(courseId: string, assignmentId: string, userId: string, attempt?: number): Promise<GradingSession> {
    const { quizLtiBase, native } = await this.nativeLaunch(courseId, `/courses/${courseId}/assignments/${assignmentId}`);
    const resourceId = native?.entry_path?.resourceId;
    if (resourceId === undefined || resourceId === null) {
      throw new Error(
        `Assignment ${assignmentId} did not launch as a New Quiz. Check that it is a New Quiz in course ${courseId}; `
        + `for a Classic quiz use update-quiz-submission-score.`
      );
    }
    const headers = { Authorization: `Bearer ${native.access_token}`, Accept: 'application/json' };

    const participants: any[] = (await axios.get(`${quizLtiBase}/api/assignments/${resourceId}/participants`, {
      params: { no_pagination: true }, headers,
    }).catch((e: any) => { throw this.normalise(e, 'listing the quiz\'s participants'); })).data;
    const participant = (Array.isArray(participants) ? participants : [])
      .find(p => String(p?.canvas_user_id) === String(userId));
    if (!participant) {
      throw new Error(`User ${userId} has not started New Quiz ${assignmentId}, so there is no attempt to grade.`);
    }

    // In-progress attempts have no submitted_at and nothing to grade yet.
    const submitted = (participant.participant_sessions ?? [])
      .filter((s: any) => s?.submitted_at)
      .sort((a: any, b: any) => String(a.created_at).localeCompare(String(b.created_at)));
    if (submitted.length === 0) {
      throw new Error(`User ${userId} has not submitted New Quiz ${assignmentId} yet.`);
    }
    const index = attempt === undefined ? submitted.length - 1 : attempt - 1;
    const chosen = submitted[index];
    if (!chosen) {
      throw new Error(
        `User ${userId} has ${submitted.length} submitted attempt(s) on New Quiz ${assignmentId}; there is no attempt ${attempt}.`
      );
    }

    const grade = (await axios.get(`${quizLtiBase}/api/participant_sessions/${chosen.id}/grade`, { headers })
      .catch((e: any) => { throw this.normalise(e, 'exchanging the launch for a grading token'); })).data;
    if (!grade?.token || !grade?.host || grade?.quiz_api_quiz_session_id == null) {
      throw new Error('The New Quizzes launch returned no grading token; the private API may have changed.');
    }
    return {
      quizApiBase: String(grade.host).replace(/\/$/, ''),
      token: grade.token,
      quizSessionId: String(grade.quiz_api_quiz_session_id),
      attempt: index + 1,
      attemptCount: submitted.length,
    };
  }

  /**
   * slug -> { id, userResponseType }. quiz-api takes a NUMERIC
   * interaction_type_id where the New Quizzes `/api/quiz/v1` item API takes an
   * interaction_type_slug, so an item built for one needs translating for the
   * other. The ids are fetched rather than hardcoded — they are per-instance
   * data, not constants.
   */
  async interactionTypeMap(courseId: string): Promise<Map<string, { id: string; userResponseType?: string }>> {
    if (!this.interactionTypes) {
      this.interactionTypes = this.get<any[]>(courseId, '/api/interaction_types')
        .catch(e => { this.interactionTypes = undefined; throw e; });
    }
    const types = await this.interactionTypes;
    return new Map(types.map(t => [t.slug, { id: String(t.id), userResponseType: t.user_response_type_options?.[0] }]));
  }

  /**
   * Error messages say "New Quizzes private API" on purpose: when
   * this breaks, the reader needs to know immediately that they are looking at
   * an undocumented surface Instructure can change without notice, not at a bug
   * in their own call.
   */
  private normalise(error: any, where: string): Error {
    const status = error?.response?.status;
    const data = error?.response?.data;
    let detail = '';
    if (data) {
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        detail = data.errors.map((e: any) => e.message ?? JSON.stringify(e)).join('; ');
      } else if (data.error) detail = String(data.error);
      else if (typeof data === 'string') detail = data;
      else detail = JSON.stringify(data);
    } else if (error instanceof Error) {
      detail = error.message;
    }
    const prefix = `New Quizzes private API ${status ?? 'error'} while ${where}`;
    return new Error(detail ? `${prefix}: ${detail.slice(0, 800)}` : prefix);
  }
}
