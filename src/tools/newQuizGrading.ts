import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CanvasClient } from "../canvasClient.js";
import type { GradingHandle, NewQuizzesLtiClient } from "../newQuizzesLti.js";
import { stripHtml } from "../html.js";

/**
 * Per-question grading for New Quizzes — opt-in, through the private quiz-api
 * SpeedGrader uses (see NewQuizzesLtiClient#grading).
 *
 * Canvas's public API can only set a New Quiz's TOTAL (grade-submission). That
 * total is overwritten the next time New Quizzes passes a score back, and it
 * leaves every question showing its old score in SpeedGrader. Grading the
 * questions themselves is the only way to make the two agree.
 */

const PRIVATE_API_NOTE =
  "Opt-in tool (CANVAS_ENABLE_ITEM_BANKS): it uses the undocumented Instructure service SpeedGrader grades "
  + "New Quizzes through, not the Canvas API, and Instructure can change or remove it without notice.";

const round2 = (n: number) => Math.round(n * 100) / 100;

interface Attempt {
  grading: GradingHandle;
  latest: any;
  rows: any[];
  questions: Map<string, { position?: number; type?: string; text: string }>;
}

async function loadAttempt(
  canvas: CanvasClient, quizApi: NewQuizzesLtiClient,
  courseId: string, assignmentId: string, userId: string, attempt?: number,
): Promise<Attempt> {
  const grading = await quizApi.grading(courseId, assignmentId, userId, attempt);
  const versions = await grading.getAll<any>('/results');
  if (versions.length === 0) {
    throw new Error(`Attempt ${grading.attempt} has no results yet; New Quizzes may still be scoring it. Try again shortly.`);
  }
  // A new version is stored on every regrade. The newest is what SpeedGrader shows.
  const latest = [...versions].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))).at(-1);
  const rows = (await grading.getAll<any>(`/results/${latest.id}/session_item_results`))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  // Question text comes from the public API. item_id there is the entry's id,
  // not the quiz item's. A question drawn from a bank isn't in this list.
  const questions = new Map<string, { position?: number; type?: string; text: string }>();
  try {
    for (const item of await canvas.listNewQuizItems(courseId, assignmentId) as any[]) {
      const entry = item?.entry;
      if (entry?.id != null) {
        questions.set(String(entry.id), {
          position: item.position, type: entry.interaction_type_slug, text: stripHtml(entry.item_body, 200),
        });
      }
    }
  } catch { /* scores still make sense without the text */ }
  return { grading, latest, rows, questions };
}

function graderComment(row: any): string | undefined {
  const content = row?.feedback?.grader_feedback?.content;
  return typeof content === 'string' && content.trim() ? stripHtml(content, 1000) : undefined;
}

function studentResponse(row: any, maxLength: number): string | undefined {
  const value = row?.scored_data?.value;
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return stripHtml(value, maxLength);
  const response = value.user_response ?? value;
  const text = JSON.stringify(response);
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function describeRow(row: any, questions: Attempt['questions'], withResponses: boolean) {
  const q = questions.get(String(row.item_id));
  const out: any = {
    position: row.position,
    item_id: row.item_id,
    ...(q?.type ? { type: q.type } : {}),
    ...(q?.text ? { question: q.text } : {}),
    score: row.score,
    points_possible: row.points_possible,
    grading_method: row.grading_method,
  };
  if (typeof row?.scored_data?.correct === 'boolean') out.correct = row.scored_data.correct;
  const comment = graderComment(row);
  if (comment) out.comment = comment;
  if (withResponses) {
    const response = studentResponse(row, 1500);
    if (response !== undefined) out.response = response;
  }
  return out;
}

/** Plain text becomes a paragraph; anything that already has tags is sent as written. */
function commentHtml(comment: string): string {
  if (/<\/?(p|br|div|span|strong|em|b|i|u|a|ul|ol|li|h[1-6]|blockquote|code|pre)\b[^>]*>/i.test(comment)) return comment;
  const escaped = comment.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<p>${escaped.replace(/\r?\n/g, '<br>')}</p>`;
}

export function registerNewQuizGradingTools(server: McpServer, canvas: CanvasClient, quizApi: NewQuizzesLtiClient) {
  // Tool: get-new-quiz-submission-results
  server.tool(
    "get-new-quiz-submission-results",
    "Show one student's New Quiz attempt question by question: each question's score, points possible, whether it "
    + "was autograded or graded by hand, any grader comment, and the student's response. Use it before "
    + "grade-new-quiz-questions to see the positions and item IDs to grade. userId is the Canvas user ID, as "
    + "list-assignment-submissions reports it. " + PRIVATE_API_NOTE,
    {
      courseId: z.string().describe("The ID of the course"),
      assignmentId: z.string().describe("The New Quiz's assignment ID"),
      userId: z.string().describe("The student's Canvas user ID"),
      attempt: z.number().int().min(1).optional().describe("Which submitted attempt, counting from 1 (default: the latest)"),
      includeResponses: z.boolean().default(true).describe("Include each response the student gave (default: true)"),
    },
    { readOnlyHint: true },
    async ({ courseId, assignmentId, userId, attempt, includeResponses = true }: {
      courseId: string; assignmentId: string; userId: string; attempt?: number; includeResponses?: boolean;
    }) => {
      try {
        const { grading, latest, rows, questions } = await loadAttempt(canvas, quizApi, courseId, assignmentId, userId, attempt);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              attempt: grading.attempt,
              attempts_submitted: grading.attemptCount,
              score: latest.score,
              points_possible: latest.points_possible,
              fudge_points: latest.fudge_points ?? 0,
              status: latest.status,
              grading_method: latest.grading_method,
              note: "Scores are in the quiz's own points. Canvas scales them to the assignment's points possible when the two differ.",
              questions: rows.map(row => describeRow(row, questions, includeResponses)),
            }),
          }],
        };
      } catch (error: any) {
        throw new Error(`Failed to get New Quiz results: ${error?.message ?? 'Unknown error'}`);
      }
    }
  );

  // Tool: grade-new-quiz-questions
  server.tool(
    "grade-new-quiz-questions",
    "Grade individual questions on a student's New Quiz attempt, as SpeedGrader does: set a question's score, add or "
    + "replace a grader comment on it, and/or set fudge points on the attempt. Pick each question by position (the "
    + "number shown in the quiz) or by item ID from get-new-quiz-submission-results. Questions not named keep their "
    + "scores. New Quizzes recalculates the total and sends it to the Canvas gradebook. Use this rather than "
    + "grade-submission for New Quizzes: an overridden total is replaced the next time New Quizzes sends a score. "
    + PRIVATE_API_NOTE,
    {
      courseId: z.string().describe("The ID of the course"),
      assignmentId: z.string().describe("The New Quiz's assignment ID"),
      userId: z.string().describe("The student's Canvas user ID"),
      attempt: z.number().int().min(1).optional().describe("Which submitted attempt, counting from 1 (default: the latest)"),
      questions: z.array(z.object({
        position: z.number().int().min(1).optional().describe("The question's position in the attempt"),
        itemId: z.string().optional().describe("The question's item_id, from get-new-quiz-submission-results"),
        score: z.number().min(0).optional().describe("Points to award, from 0 up to the question's points possible"),
        comment: z.string().optional().describe("Grader comment shown to the student on this question. Plain text or HTML. Replaces any comment already there; an empty string removes it."),
      })).optional().describe("The questions to change. Give position or itemId for each, and score, comment, or both."),
      fudgePoints: z.number().optional().describe("Points added to (or, if negative, taken from) the attempt's total. Sets the attempt's fudge points, replacing any already there. Use it for extra credit beyond a question's points possible."),
    },
    { idempotentHint: true },
    async ({ courseId, assignmentId, userId, attempt, questions = [], fudgePoints }: {
      courseId: string; assignmentId: string; userId: string; attempt?: number;
      questions?: { position?: number; itemId?: string; score?: number; comment?: string }[]; fudgePoints?: number;
    }) => {
      if (questions.length === 0 && fudgePoints === undefined) {
        throw new Error('Provide questions, fudgePoints, or both. Nothing to update.');
      }
      for (const q of questions) {
        if ((q.position === undefined) === (q.itemId === undefined)) {
          throw new Error('Name each question by exactly one of position or itemId.');
        }
        if (q.score === undefined && q.comment === undefined) {
          throw new Error(`Question ${q.position ?? q.itemId} has neither a score nor a comment to set.`);
        }
      }

      try {
        const { grading, latest, rows, questions: questionInfo } =
          await loadAttempt(canvas, quizApi, courseId, assignmentId, userId, attempt);

        // Resolve and check every change before sending any of them.
        const changes = new Map<any, { score?: number; comment?: string }>();
        for (const q of questions) {
          const label = q.position !== undefined ? `position ${q.position}` : `item ${q.itemId}`;
          const row = q.position !== undefined
            ? rows.find(r => Number(r.position) === q.position)
            : rows.find(r => String(r.item_id) === q.itemId);
          if (!row) {
            const have = rows.map(r => `${r.position} (item ${r.item_id})`).join(', ');
            throw new Error(`Attempt ${grading.attempt} has no question at ${label}. Its questions: ${have}.`);
          }
          if (changes.has(row)) throw new Error(`Question at ${label} is named more than once.`);
          if (q.score !== undefined && typeof row.points_possible === 'number' && q.score > row.points_possible) {
            throw new Error(
              `Question at ${label} is worth ${row.points_possible} point(s); ${q.score} is more than that. `
              + `Use fudgePoints for extra credit.`
            );
          }
          changes.set(row, { score: q.score, comment: q.comment });
        }

        const before = rows.map(r => ({ position: r.position, score: r.score }));
        // Every row goes back, changed or not: the POST stores a whole new
        // version, and a row left out would lose its score.
        const results = rows.map(original => {
          const { id: _id, ...row } = original;
          const change = changes.get(original);
          if (!change) return row;
          const next: any = { ...row };
          if (change.score !== undefined) next.score = change.score;
          if (change.comment !== undefined) {
            // Empty content, not a missing key: quiz-api keeps the previous
            // comment when grader_feedback is left out.
            const content = change.comment.trim() === '' ? '' : commentHtml(change.comment);
            next.feedback = { ...(row.feedback ?? {}), grader_feedback: { content } };
          }
          return next;
        });

        const saved: any = await grading.post('/results', {
          results,
          fudge_points: fudgePoints ?? latest.fudge_points ?? 0,
        });
        canvas.invalidateAssignments(courseId);

        const changed = [...changes.entries()].map(([row, change]) => {
          const was = before.find(b => b.position === row.position)?.score;
          const q = questionInfo.get(String(row.item_id));
          const parts = [`Q${row.position}${q?.text ? ` (${q.text.slice(0, 60)})` : ''}`];
          if (change.score !== undefined) parts.push(`${was ?? '—'} → ${change.score}/${row.points_possible}`);
          if (change.comment !== undefined) parts.push(change.comment.trim() ? 'comment set' : 'comment removed');
          return `- ${parts.join(': ')}`;
        });
        const fudge = fudgePoints !== undefined ? `\n- Fudge points: ${latest.fudge_points ?? 0} → ${fudgePoints}` : '';
        const total = typeof saved?.score === 'number'
          ? `${round2(latest.score ?? 0)} → ${round2(saved.score)} of ${saved.points_possible ?? latest.points_possible}`
          : 'not reported';

        return {
          content: [{
            type: "text",
            text: `Graded attempt ${grading.attempt} of ${grading.attemptCount} for user ${userId} on New Quiz ${assignmentId}.\n`
              + `${changed.join('\n')}${fudge}\n`
              + `Quiz total: ${total} (quiz points; Canvas scales them to the assignment's points possible). `
              + `New Quizzes sends the new total to the gradebook on its own, usually within seconds. If the quiz keeps `
              + `the highest or latest attempt, the gradebook shows that attempt's score.`,
          }],
        };
      } catch (error: any) {
        throw new Error(`Failed to grade New Quiz questions: ${error?.message ?? 'Unknown error'}`);
      }
    }
  );
}
