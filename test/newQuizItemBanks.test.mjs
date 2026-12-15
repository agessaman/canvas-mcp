// New Quizzes item banks — the LTI handshake and the quiz-api wire format.
//
// These tools are the only part of the server that talks to hosts other than
// Canvas, so the mock here stands in for all three at once: Canvas, the
// quiz-lti tool backend, and the quiz-api bank service. One HTTP server answers
// all of them and tells them apart by the Host header, which is also how the
// tests assert that the hosts were DERIVED from the external tool's url rather
// than assumed.
//
// `*.localhost` is used for the quiz-lti/quiz-api names because the client
// picks the host out of the tool url, and the substring "quiz-lti" has to be in
// it for the tool to be recognised at all. It resolves to loopback on macOS and
// on glibc/systemd Linux; the suite skips itself rather than failing red if a
// resolver disagrees.
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import dns from 'node:dns';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COURSE = '202020';
const TOOL_ID = 229;
const QUIZ = '371872';

const resolvesLocally = await new Promise(resolve => {
  dns.lookup('quiz-lti.localhost', err => resolve(!err));
});

// A JWT the client will parse for `exp`. Only the payload is ever read — the
// signature is never checked by anything in this repo, so a placeholder is fine.
function fakeJwt(claims) {
  const part = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${part({ alg: 'HS512' })}.${part(claims)}.c2lnbmF0dXJl`;
}

// The launch blob Canvas embeds in the Item Banks page. The client finds it with
// a regex over the raw HTML, so the shape of the surrounding page matters:
// it is inside a <script>, with other ENV keys around it.
function banksPage(backendUrl) {
  const blob = JSON.stringify({
    params: { backend_url: backendUrl, oauth_consumer_key: 'key', custom_canvas_course_id: COURSE },
    signature: 'c2lnbmVkLWJ5LWNhbnZhcw==',
    basename: `/courses/${COURSE}`,
    launchType: 'regular',
  });
  return `<!DOCTYPE html><html><head><script>
    ENV = {"current_user_id":"1","NEW_QUIZZES":${blob},"context_asset_string":"course_${COURSE}"};
  </script></head><body><div id="ams_container"></div></body></html>`;
}

/**
 * Serve Canvas, quiz-lti and quiz-api from one socket, run `body` against a
 * server wired to it, and hand back every request that was made.
 */
async function withMockHosts(body, { overrides = {} } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => (raw += chunk));
    req.on('end', () => {
      const host = (req.headers.host ?? '').split(':')[0];
      const url = new URL(req.url, `http://${host}`);
      const record = {
        host,
        method: req.method,
        path: url.pathname,
        query: url.searchParams,
        auth: req.headers.authorization,
        cookie: req.headers.cookie,
        body: raw ? JSON.parse(raw) : null,
      };
      requests.push(record);

      const send = (status, payload, headers = {}) => {
        const isHtml = typeof payload === 'string';
        res.writeHead(status, { 'Content-Type': isHtml ? 'text/html' : 'application/json', ...headers });
        res.end(isHtml ? payload : JSON.stringify(payload ?? {}));
      };

      const override = overrides[`${req.method} ${url.pathname}`];
      if (override) {
        const answer = override(record, requests);
        if (answer) return send(answer.status ?? 200, answer.body, answer.headers);
      }

      const { port } = server.address();
      const quizLti = `http://quiz-lti.localhost:${port}`;
      const quizApi = `http://quiz-api.localhost:${port}`;

      // --- Canvas ---
      if (url.pathname === `/api/v1/courses/${COURSE}/external_tools`) {
        return send(200, [
          { id: 7, name: 'Google Apps', url: 'https://www.google.com/lti' },
          { id: 8, name: 'Broken', url: null },
          { id: TOOL_ID, name: 'Quizzes 2', url: `${quizLti}/lti/launch` },
        ]);
      }
      if (url.pathname === '/login/session_token') {
        const to = new URL(url.searchParams.get('return_to')).pathname;
        return send(200, { session_url: `http://127.0.0.1:${port}/banks-redirect?to=${encodeURIComponent(to)}` });
      }
      if (url.pathname === '/banks-redirect') {
        return send(302, {}, { Location: url.searchParams.get('to'), 'Set-Cookie': 'canvas_session=abc; Path=/; HttpOnly' });
      }
      // The banks page and a quiz's assignment page carry the same launch blob.
      if (url.pathname === `/courses/${COURSE}/banks/${TOOL_ID}` || url.pathname === `/courses/${COURSE}/assignments/${QUIZ}`) {
        return send(200, banksPage(quizLti));
      }
      // --- Canvas public New Quizzes API, for the stimulus tools' checks and readbacks ---
      const items = `/api/quiz/v1/courses/${COURSE}/quizzes/${QUIZ}/items`;
      if (url.pathname === `${items}/10039` || url.pathname === `${items}/9307`) {
        return send(200, {
          id: url.pathname.split('/').pop(), entry_type: 'Stimulus', position: 7,
          entry: { id: '208', title: 'Source A', body: '<p>Passage.</p>', instructions: '', orientation: 'left', source_url: '' },
        });
      }
      if (url.pathname === `${items}/9305`) {
        return send(200, { id: '9305', entry_type: 'Item', entry: { interaction_type_slug: 'essay' } });
      }
      if (url.pathname === `${items}/10040`) {
        const patch = [...requests].reverse().find(r => r.method === 'PATCH' && r.path.endsWith('/quiz_entries/10040'));
        return send(200, { id: '10040', entry_type: 'Item', stimulus_quiz_entry_id: patch?.body?.quiz_entry?.stimulus_quiz_entry_id ?? '' });
      }
      if (url.pathname === items && req.method === 'POST') {
        return send(200, { id: '10040', points_possible: 1, entry_type: 'Item' });
      }
      if (url.pathname === `/api/v1/courses/${COURSE}`) {
        return send(200, { id: Number(COURSE), name: 'Sandbox', account: { id: 4, root_account_id: 1 } });
      }
      if (url.pathname === '/api/v1/jwts') {
        return send(200, { token: fakeJwt({ sub: 'user', exp: Math.floor(Date.now() / 1000) + 7200 }) });
      }

      // --- quiz-lti ---
      if (url.pathname === '/api/native/launch') {
        return send(200, {
          access_token: 'lti-access-token',
          launch_token: fakeJwt({ aud: ['quiz-lti'], exp: Math.floor(Date.now() / 1000) + 7200 }),
          item_banks_scope: { type: 'course', uuid: 'course-uuid', title: 'Sandbox' },
          entry_path: { workflow: 'build', resourceId: 945 },
        });
      }
      if (url.pathname === '/api/sdk_tokens/banks.build') {
        return send(200, {
          host: quizApi,
          token: fakeJwt({ scope: 'banks.build', exp: Math.floor(Date.now() / 1000) + 86400 }),
        });
      }

      if (url.pathname === '/api/assignments/945') {
        return send(200, {
          host: quizApi,
          quiz_api_quiz_id: 926,
          token: fakeJwt({ scope: 'quiz.build', resource_id: '926', exp: Math.floor(Date.now() / 1000) + 86400 }),
        });
      }

      // --- quiz-api ---
      if (url.pathname === '/api/quizzes/926/stimuli' && req.method === 'POST') {
        return send(201, { id: '208', ...record.body?.stimulus });
      }
      if (url.pathname === '/api/quizzes/926/quiz_entries' && req.method === 'POST') {
        return send(201, { id: '10039', entry_type: 'Stimulus', position: 7 });
      }
      if (url.pathname === '/api/quizzes/926/quiz_entries/10040' && req.method === 'PATCH') {
        return send(200, { id: '10040', stimulus_quiz_entry_id: record.body?.quiz_entry?.stimulus_quiz_entry_id });
      }
      if (url.pathname === '/api/quizzes/926/stimuli/208' && req.method === 'PATCH') {
        return send(200, { id: '208', ...record.body?.stimulus });
      }
      if (url.pathname === '/api/banks') {
        return send(200, [{ id: '136', title: 'Pre-Columbian America', entry_count: 3, item_entry_count: 3, shared_count: 0, permission: 'edit', archived: false }], { total: '290' });
      }
      if (url.pathname === '/api/banks/136') {
        return send(200, { id: '136', title: 'Pre-Columbian America', entry_count: 3 });
      }
      if (url.pathname === '/api/banks/136/bank_entries/search') {
        return send(200, {
          total: 1,
          entries: [{
            id: '1027',
            entry_type: 'Item',
            updated_at: '2026-09-17T00:00:00Z',
            entry: { id: '9454', title: 'q', item_body: '<p>q</p>', status: 'mutable', interaction_type: { id: '1', slug: 'choice' } },
          }],
          filters: { interaction_types: [], tags: [] },
        });
      }
      if (url.pathname === '/api/interaction_types') {
        return send(200, [
          { id: '1', slug: 'choice', name: 'Multiple Choice', user_response_type_options: ['Uuid'] },
          { id: '9', slug: 'essay', name: 'Essay', user_response_type_options: ['Text'] },
        ]);
      }
      if (url.pathname === '/api/banks/136/items' && req.method === 'POST') {
        return send(201, { id: '11364', title: record.body?.item?.title ?? null, status: 'mutable' });
      }
      if (url.pathname === '/api/banks/136/bank_entries' && req.method === 'POST') {
        return send(201, { id: '2460', bank_id: '136', entry_type: 'Item' });
      }
      if (url.pathname === '/api/banks/136/items/11364' && req.method === 'PATCH') {
        return send(200, { id: '11364', title: record.body?.item?.title ?? null });
      }
      if (url.pathname === '/api/banks/136/bank_entries/2460' && req.method === 'DELETE') {
        return send(204, {});
      }

      // --- per-question grading: quiz-lti hands out the grade token, quiz-api holds the results ---
      if (url.pathname === '/api/assignments/945/participants') {
        return send(200, [
          { id: 1, canvas_user_id: 5555, participant_sessions: [] },
          { id: 2, canvas_user_id: 6199, participant_sessions: [
            // Out of order on purpose, plus an attempt still in progress.
            { id: '502', created_at: '2026-12-03T00:00:00Z', submitted_at: null },
            { id: '501', created_at: '2026-12-02T00:00:00Z', submitted_at: '2026-12-02T00:10:00Z' },
            { id: '500', created_at: '2026-12-01T00:00:00Z', submitted_at: '2026-12-01T00:10:00Z' },
          ] },
        ]);
      }
      if (/^\/api\/participant_sessions\/50[01]\/grade$/.test(url.pathname)) {
        const sessionId = url.pathname.split('/')[3] === '501' ? 777 : 776;
        return send(200, {
          host: quizApi,
          quiz_api_quiz_session_id: sessionId,
          token: fakeJwt({ scope: 'quiz_session.grade', exp: Math.floor(Date.now() / 1000) + 86400 }),
        });
      }
      if (url.pathname === '/api/quiz_sessions/777/results' && req.method === 'GET') {
        return send(200, [
          { id: '41', created_at: '2026-12-05T00:00:00Z', score: 2, points_possible: 4, fudge_points: 1, status: 'graded', grading_method: 'manual_grading' },
          { id: '40', created_at: '2026-12-02T00:10:00Z', score: 1, points_possible: 4, fudge_points: null, status: 'graded', grading_method: 'autograde' },
        ]);
      }
      if (url.pathname === '/api/quiz_sessions/777/results/41/session_item_results') {
        return send(200, [
          { item_id: '902', position: 2, score: 0, points_possible: 2, grading_method: 'manual_grading', feedback: { item_feedback: {}, grader_feedback: { content: '<p>Old note</p>' } }, scored_data: { correct: false, value: '<p>An essay answer.</p>' } },
          { item_id: '901', position: 1, score: 1, points_possible: 1, grading_method: 'autograde', feedback: { item_feedback: {} }, scored_data: { correct: true, value: { user_response: 'abc' } } },
        ]);
      }
      if (url.pathname === '/api/quiz_sessions/777/results' && req.method === 'POST') {
        const total = (record.body?.results ?? []).reduce((sum, r) => sum + (r.score ?? 0), 0) + (record.body?.fudge_points ?? 0);
        return send(201, { id: '42', score: total, points_possible: 4, status: 'graded', grading_method: 'manual_grading' });
      }

      return send(404, { error: `mock has no route for ${req.method} ${url.pathname}` });
    });
  });

  // Listen on every interface so the same socket answers to 127.0.0.1 and to
  // the *.localhost names (which resolve to ::1 on some systems).
  await new Promise(resolve => server.listen(0, resolve));
  const { port } = server.address();

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoRoot, 'dist/index.js')],
    cwd: repoRoot,
    env: {
      ...process.env,
      CANVAS_API_TOKEN: 'test-token',
      CANVAS_BASE_URL: `http://127.0.0.1:${port}`,
      CANVAS_ENABLE_ITEM_BANKS: 'true',
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'item-bank-test', version: '1.0.0' });
  await client.connect(transport);

  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content ?? []).map(part => part.text).join('\n');
    return { result, text, isError: result.isError === true };
  };

  try {
    return await body({ call, requests, port, client });
  } finally {
    await client.close();
    await new Promise(resolve => server.close(resolve));
  }
}

const itemBankTest = (name, fn, opts) =>
  test(name, { skip: resolvesLocally ? false : 'quiz-lti.localhost does not resolve to loopback here' }, () =>
    withMockHosts(fn, opts));

itemBankTest('the handshake reaches the hosts named by the external tool, not hardcoded ones', async ({ call, requests }) => {
  const { text } = await call('list-item-banks', { courseId: COURSE });
  assert.match(text, /Pre-Columbian America/);

  const hostFor = p => requests.find(r => r.path === p)?.host;
  assert.equal(hostFor('/api/native/launch'), 'quiz-lti.localhost', 'the launch must go to the tool url\'s host');
  assert.equal(hostFor('/api/sdk_tokens/banks.build'), 'quiz-lti.localhost');
  assert.equal(hostFor('/api/banks'), 'quiz-api.localhost', 'the bank API host must come from the sdk token response');
  assert.equal(hostFor('/login/session_token'), '127.0.0.1', 'Canvas itself is still Canvas');
});

itemBankTest('the launch replays Canvas\'s own signature and never leaks the Canvas token to quiz-*', async ({ call, requests }) => {
  await call('list-item-banks', { courseId: COURSE });

  const launch = requests.find(r => r.path === '/api/native/launch');
  assert.equal(launch.body.signature, 'c2lnbmVkLWJ5LWNhbnZhcw==', 'the signature must be the one Canvas computed');
  assert.equal(launch.body.params.oauth_consumer_key, 'key', 'the params must be Canvas\'s, passed through unaltered');

  const jwts = requests.find(r => r.path === '/api/v1/jwts');
  assert.equal(jwts.query.get('context_id'), '1', 'the JWT is scoped to the ROOT account (1), not the course account (4)');
  assert.equal(jwts.query.get('workflows[]'), 'new_quizzes_native_launch');

  // The Canvas API token is the user's only real credential. It must reach
  // Canvas and nothing else.
  for (const request of requests.filter(r => r.host !== '127.0.0.1')) {
    assert.ok(
      !String(request.auth ?? '').includes('test-token'),
      `the Canvas API token was sent to ${request.host}${request.path}`
    );
  }

  const page = requests.find(r => r.path === `/courses/${COURSE}/banks/${TOOL_ID}`);
  assert.match(page.cookie ?? '', /canvas_session=abc/, 'the banks page only renders for a request carrying the session cookie');
});

itemBankTest('quiz-api is given the raw token, with no Bearer prefix', async ({ call, requests }) => {
  await call('list-item-banks', { courseId: COURSE });
  const banks = requests.find(r => r.host === 'quiz-api.localhost');
  assert.ok(banks.auth, 'quiz-api was called with no Authorization header at all');
  assert.ok(
    !banks.auth.startsWith('Bearer '),
    'quiz-api rejects a Bearer-prefixed token with a misleading JWT::DecodeError — it takes the raw JWT'
  );
  assert.match(banks.auth, /^ey/, 'the raw JWT should be the whole header value');
});

itemBankTest('the launch is done once per course and reused across calls', async ({ call, requests }) => {
  await call('list-item-banks', { courseId: COURSE });
  await call('get-item-bank', { courseId: COURSE, bankId: '136' });
  await call('list-item-bank-questions', { courseId: COURSE, bankId: '136' });

  const launches = requests.filter(r => r.path === '/api/native/launch');
  assert.equal(launches.length, 1, 'the whole handshake should run once and the token be reused');
});

itemBankTest('a 401 from quiz-api triggers exactly one relaunch', async ({ call, requests }) => {
  const { text } = await call('list-item-banks', { courseId: COURSE });
  assert.match(text, /Pre-Columbian America/, 'the retried call should succeed');
  assert.equal(
    requests.filter(r => r.path === '/api/native/launch').length, 2,
    'an expired token should be re-minted once'
  );
}, {
  overrides: {
    'GET /api/banks': (_record, requests) =>
      requests.filter(r => r.path === '/api/banks').length === 1
        ? { status: 401, body: { error: 'Signature has expired' } }
        : null,
  },
});

itemBankTest('a token quiz-api refuses twice is reported, not retried forever', async ({ call, requests }) => {
  const { text, isError } = await call('list-item-banks', { courseId: COURSE });
  assert.ok(isError, 'a persistent 401 must surface as an error');
  assert.match(text, /private/, 'the error should say the private API is what failed');
  assert.equal(
    requests.filter(r => r.path === '/api/banks').length, 2,
    'exactly two attempts: the original and one relaunch'
  );
}, {
  overrides: { 'GET /api/banks': () => ({ status: 401, body: { error: 'Signature has expired' } }) },
});

itemBankTest('a course without the Quizzes 2 tool is explained rather than 404ing', async ({ call }) => {
  const { text, isError } = await call('list-item-banks', { courseId: COURSE });
  assert.ok(isError);
  assert.match(text, /no Quizzes 2 \(New Quizzes\) LTI tool/);
}, {
  overrides: {
    [`GET /api/v1/courses/${COURSE}/external_tools`]: () => ({ body: [{ id: 7, name: 'Google Apps', url: 'https://www.google.com/lti' }] }),
  },
});

itemBankTest('a redirect that leaves Canvas is refused rather than followed with the session cookie', async ({ call }) => {
  const { text, isError } = await call('list-item-banks', { courseId: COURSE });
  assert.ok(isError);
  assert.match(text, /redirected off Canvas/);
  assert.match(text, /session cookie/, 'the reason matters: the request carries a live credential');
}, {
  overrides: {
    'GET /banks-redirect': () => ({ status: 302, body: {}, headers: { Location: 'http://evil.localhost:9/steal' } }),
  },
});

itemBankTest('creating a question stores the item and then links it into the bank', async ({ call, requests }) => {
  const { text } = await call('create-item-bank-question', {
    courseId: COURSE,
    bankId: '136',
    interactionType: 'choice',
    body: 'Which ocean borders Washington?',
    choices: ['Atlantic', 'Pacific'],
    correctChoiceIndex: 1,
    title: 'oceans',
  });
  assert.match(text, /entryId 2460/);
  assert.match(text, /itemId 11364/);

  const create = requests.find(r => r.path === '/api/banks/136/items' && r.method === 'POST');
  const item = create.body.item;
  // quiz-api takes a NUMERIC interaction_type_id, where the New Quizzes item
  // API takes an interaction_type_slug. Sending the slug silently fails.
  assert.equal(item.interaction_type_id, '1');
  assert.equal(item.interaction_type_slug, undefined, 'the slug must be translated away, not passed alongside');
  assert.equal(item.user_response_type, 'Uuid', 'taken from the interaction type, not guessed');
  assert.equal(item.scoring_algorithm, 'Equivalence');
  assert.equal(item.item_body, '<p>Which ocean borders Washington?</p>');
  assert.equal(item.scoring_data.value, item.interaction_data.choices[1].id, 'the answer key must name the correct choice');

  // A question is not in the bank until a bank_entry links it there. Creating
  // only the item leaves it real and unreachable.
  const link = requests.find(r => r.path === '/api/banks/136/bank_entries' && r.method === 'POST');
  assert.deepEqual(link.body, { bank_entry: { bank_id: '136', entry_type: 'Item', entry_id: '11364' } });
});

itemBankTest('a question that could not be linked says the item is orphaned', async ({ call }) => {
  const { text, isError } = await call('create-item-bank-question', {
    courseId: COURSE, bankId: '136', interactionType: 'essay', body: 'Explain.',
  });
  assert.ok(isError);
  assert.match(text, /item ID 11364/, 'the orphaned item\'s id is the only way to find it again');
  assert.match(text, /not in any bank/);
}, {
  overrides: { 'POST /api/banks/136/bank_entries': () => ({ status: 422, body: { errors: [{ message: 'nope' }] } }) },
});

itemBankTest('updating a question replaces its content without trying to change its type', async ({ call, requests }) => {
  const { text } = await call('update-item-bank-question', {
    courseId: COURSE, bankId: '136', itemId: '11364',
    interactionType: 'choice', body: 'Edited?', choices: ['a', 'b'], correctChoiceIndex: 0, title: 'v2',
  });
  assert.match(text, /Updated question 11364/);

  const patch = requests.find(r => r.method === 'PATCH');
  assert.equal(patch.path, '/api/banks/136/items/11364');
  assert.equal(patch.body.item.item_body, '<p>Edited?</p>');
  assert.equal(
    patch.body.item.interaction_type_id, undefined,
    'a question\'s type cannot be changed on update; sending it would imply otherwise'
  );
});

itemBankTest('an immutable question explains why the edit was refused', async ({ call }) => {
  const { text, isError } = await call('update-item-bank-question', {
    courseId: COURSE, bankId: '136', itemId: '11364', interactionType: 'essay', body: 'x',
  });
  assert.ok(isError);
  assert.match(text, /seen by a student/);
}, {
  overrides: {
    'PATCH /api/banks/136/items/11364': () => ({
      status: 422,
      body: { errors: [{ message: 'cannot update an immutable item' }] },
    }),
  },
});

itemBankTest('deleting takes the entry id, and the two ids are both reported when listing', async ({ call, requests }) => {
  const { text: listed } = await call('list-item-bank-questions', { courseId: COURSE, bankId: '136' });
  assert.match(listed, /"entryId": "1027"/);
  assert.match(listed, /"itemId": "9454"/);

  const { text } = await call('delete-item-bank-question', { courseId: COURSE, bankId: '136', entryId: '2460' });
  assert.match(text, /Removed question 2460/);
  assert.ok(requests.some(r => r.method === 'DELETE' && r.path === '/api/banks/136/bank_entries/2460'));
});

itemBankTest('listing questions filters by type using the ids the service reports', async ({ call, requests }) => {
  await call('list-item-bank-questions', { courseId: COURSE, bankId: '136', interactionType: 'essay', text: 'photosynthesis' });
  const search = requests.find(r => r.path === '/api/banks/136/bank_entries/search');
  assert.equal(search.query.get('interaction_type_ids[]'), '9', 'the slug must be resolved to this instance\'s id');
  assert.equal(search.query.get('text'), 'photosynthesis');
});

itemBankTest('the bank list reports the whole collection size, not just the page', async ({ call }) => {
  const { text } = await call('list-item-banks', { courseId: COURSE, perPage: 1 });
  assert.match(text, /1 of 290 bank\(s\)/);
  assert.match(text, /pass page 2 for more/);
});

// --- stimuli: the quiz.build launch and the editor's quiz-api calls ---

itemBankTest('a stimulus is created on quiz-api with a token from the quiz\'s own launch', async ({ call, requests }) => {
  const { text, isError } = await call('create-new-quiz-stimulus', {
    courseId: COURSE, assignmentId: QUIZ, title: 'Source A', body: '<p>Passage.</p>',
  });
  assert.ok(!isError, text);
  assert.match(text, /as item 10039/);

  // The launch comes from the quiz's assignment page, not the banks page.
  const session = requests.find(r => r.path === '/login/session_token');
  assert.match(session.query.get('return_to'), new RegExp(`/courses/${COURSE}/assignments/${QUIZ}$`));
  const exchange = requests.find(r => r.path === '/api/assignments/945');
  assert.equal(exchange.query.get('scope'), 'quiz.build');
  assert.ok(exchange.query.get('launch_token'), 'the launch token must be passed on');

  const created = requests.find(r => r.method === 'POST' && r.path === '/api/quizzes/926/stimuli');
  assert.equal(created.host, 'quiz-api.localhost');
  assert.doesNotMatch(created.auth, /^Bearer /, 'quiz-api takes the raw token');
  assert.equal(created.body.stimulus.title, 'Source A');
  assert.equal(created.body.stimulus.orientation, 'left');

  const placed = requests.find(r => r.method === 'POST' && r.path === '/api/quizzes/926/quiz_entries');
  assert.deepEqual(
    { type: placed.body.quiz_entry.entry_type, id: placed.body.quiz_entry.entry_id },
    { type: 'Stimulus', id: '208' },
  );
});

itemBankTest('a new question is attached to a stimulus after it is created, and read back', async ({ call, requests }) => {
  const { text, isError } = await call('create-new-quiz-item', {
    courseId: COURSE, assignmentId: QUIZ, interactionType: 'essay', body: 'Discuss the passage.',
    stimulusQuizEntryId: '10039',
  });
  assert.ok(!isError, text);
  assert.match(text, /Attached to stimulus 10039/);
  assert.doesNotMatch(text, /WARNING/);

  const order = requests.map(r => `${r.method} ${r.path}`);
  const check = order.indexOf(`GET /api/quiz/v1/courses/${COURSE}/quizzes/${QUIZ}/items/10039`);
  const create = order.indexOf(`POST /api/quiz/v1/courses/${COURSE}/quizzes/${QUIZ}/items`);
  const attach = order.indexOf('PATCH /api/quizzes/926/quiz_entries/10040');
  assert.ok(check >= 0 && check < create && create < attach, `expected check, create, attach; got ${order.join(', ')}`);
  assert.equal(requests[attach].body.quiz_entry.stimulus_quiz_entry_id, '10039');
});

itemBankTest('attaching to something that is not a stimulus creates nothing', async ({ call, requests }) => {
  const { text, isError } = await call('create-new-quiz-item', {
    courseId: COURSE, assignmentId: QUIZ, interactionType: 'essay', body: 'Discuss.',
    stimulusQuizEntryId: '9305',
  });
  assert.ok(isError);
  assert.match(text, /is not a stimulus \(its entry_type is Item\)/);
  assert.ok(!requests.some(r => r.method === 'POST' && r.path.endsWith('/items')));
});

itemBankTest('a question is detached from its stimulus with null', async ({ call, requests }) => {
  const { text, isError } = await call('update-new-quiz-item', {
    courseId: COURSE, assignmentId: QUIZ, itemId: '10040', stimulusQuizEntryId: null,
  });
  assert.ok(!isError, text);
  assert.match(text, /Detached/);
  const patch = requests.find(r => r.method === 'PATCH' && r.path === '/api/quizzes/926/quiz_entries/10040');
  assert.equal(patch.body.quiz_entry.stimulus_quiz_entry_id, null);
});

itemBankTest('updating a stimulus resends the fields it is not changing', async ({ call, requests }) => {
  const { text, isError } = await call('update-new-quiz-stimulus', {
    courseId: COURSE, assignmentId: QUIZ, stimulusItemId: '10039', title: 'Source A (revised)',
  });
  assert.ok(!isError, text);
  const patch = requests.find(r => r.method === 'PATCH' && r.path === '/api/quizzes/926/stimuli/208');
  assert.equal(patch.body.stimulus.title, 'Source A (revised)');
  assert.equal(patch.body.stimulus.body, '<p>Passage.</p>');
  assert.equal(patch.body.stimulus.orientation, 'left');
});

itemBankTest('grade-new-quiz-questions resends every row with only the named ones changed', async ({ call, requests }) => {
  const { text, isError } = await call('grade-new-quiz-questions', {
    courseId: COURSE, assignmentId: QUIZ, userId: '6199',
    questions: [{ position: 2, score: 1.5, comment: 'Good start.\nCite <one> source.' }],
  });
  assert.equal(isError, false, text);

  // The latest SUBMITTED attempt (501, not the in-progress 502), via its own grade token.
  assert.ok(requests.some(r => r.path === '/api/participant_sessions/501/grade' && r.auth === 'Bearer lti-access-token'));
  const post = requests.find(r => r.method === 'POST' && r.path === '/api/quiz_sessions/777/results');
  assert.ok(post, 'the results were never posted');
  assert.equal(post.host, 'quiz-api.localhost');
  assert.doesNotMatch(post.auth, /^Bearer /, 'quiz-api reads the raw JWT');

  // Both rows go back, based on the newest result version, with fudge points kept.
  assert.equal(post.body.fudge_points, 1);
  const byItem = Object.fromEntries(post.body.results.map(r => [r.item_id, r]));
  assert.equal(post.body.results.length, 2);
  assert.equal(byItem['901'].score, 1, 'an unnamed question keeps its score');
  assert.equal(byItem['902'].score, 1.5);
  assert.equal(byItem['902'].feedback.grader_feedback.content, '<p>Good start.<br>Cite &lt;one&gt; source.</p>');
  assert.deepEqual(byItem['902'].feedback.item_feedback, {}, 'the question\'s own feedback is left alone');

  assert.match(text, /attempt 2 of 2/);
  assert.match(text, /Q2: 0 → 1\.5\/2: comment set/);
  assert.match(text, /2 → 3\.5 of 4/);
});

itemBankTest('an empty comment clears it instead of leaving the old one in place', async ({ call, requests }) => {
  const { isError, text } = await call('grade-new-quiz-questions', {
    courseId: COURSE, assignmentId: QUIZ, userId: '6199', questions: [{ itemId: '902', comment: '' }],
  });
  assert.equal(isError, false, text);
  const post = requests.find(r => r.method === 'POST' && r.path === '/api/quiz_sessions/777/results');
  const row = post.body.results.find(r => r.item_id === '902');
  // quiz-api keeps the previous comment when the key is missing.
  assert.deepEqual(row.feedback.grader_feedback, { content: '' });
  assert.equal(row.score, 0);
});

itemBankTest('grade-new-quiz-questions checks every change before posting any', async ({ call, requests }) => {
  const over = await call('grade-new-quiz-questions', {
    courseId: COURSE, assignmentId: QUIZ, userId: '6199',
    questions: [{ position: 1, score: 1 }, { position: 2, score: 3 }],
  });
  assert.equal(over.isError, true);
  assert.match(over.text, /worth 2 point\(s\); 3 is more than that/);

  const missing = await call('grade-new-quiz-questions', {
    courseId: COURSE, assignmentId: QUIZ, userId: '6199', questions: [{ position: 7, score: 1 }],
  });
  assert.match(missing.text, /no question at position 7\. Its questions: 1 \(item 901\), 2 \(item 902\)/);

  const noAttempt = await call('grade-new-quiz-questions', {
    courseId: COURSE, assignmentId: QUIZ, userId: '6199', attempt: 3, questions: [{ position: 1, score: 1 }],
  });
  assert.match(noAttempt.text, /has 2 submitted attempt\(s\).*no attempt 3/);

  const notStarted = await call('grade-new-quiz-questions', {
    courseId: COURSE, assignmentId: QUIZ, userId: '5555', questions: [{ position: 1, score: 1 }],
  });
  assert.match(notStarted.text, /has not submitted/);

  assert.ok(!requests.some(r => r.method === 'POST' && r.path.endsWith('/results')), 'nothing may be posted');
});

itemBankTest('get-new-quiz-submission-results reads the newest version question by question', async ({ call }) => {
  const { text, isError } = await call('get-new-quiz-submission-results', { courseId: COURSE, assignmentId: QUIZ, userId: '6199' });
  assert.equal(isError, false, text);
  const out = JSON.parse(text);
  assert.equal(out.attempt, 2);
  assert.equal(out.score, 2);
  assert.equal(out.fudge_points, 1);
  assert.deepEqual(out.questions.map(q => q.position), [1, 2]);
  assert.equal(out.questions[1].comment, 'Old note');
  assert.equal(out.questions[1].response, 'An essay answer.');
  assert.equal(out.questions[0].response, '"abc"');
});
