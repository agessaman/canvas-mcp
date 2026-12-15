#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createRequire } from "node:module";
import * as dotenv from "dotenv";
import { CanvasConfig, itemBanksEnabled } from './types.js';
import { CanvasClient } from './canvasClient.js';
import { registerCourseTools } from './tools/courses.js';
import { registerStudentTools } from './tools/students.js';
import { registerAssignmentTools } from './tools/assignments.js';
import { registerAssignmentGroupTools } from './tools/assignmentGroups.js';
import { registerModuleTools } from './tools/modules.js';
import { registerPageTools } from './tools/pages.js';
import { registerSectionTools } from './tools/sections.js';
import { registerSubmissionTools } from './tools/submissions.js';
import { registerRubricTools } from './tools/rubrics.js';
import { registerPrompts } from "./tools/prompts.js";
import { registerQuizTools } from "./tools/quizzes.js";
import { registerQuizResultTools } from "./tools/quizResults.js";
import { registerQuestionBankTools } from './tools/questionBanks.js';
import { registerEportfolioTools } from './tools/eportfolios.js';
import { registerTodoTools } from './tools/todo.js';
import { registerNewQuizTools } from './tools/newQuizzes.js';
import { registerGradeTools } from './tools/grades.js';
import { registerConversationTools } from './tools/conversations.js';
import { registerFileTools } from './tools/files.js';
import { registerOutcomeTools } from './tools/outcomes.js';
import { registerGradingTools } from './tools/grading.js';
import { registerGradingPracticeTools } from './tools/gradingPractice.js';
import { clearRosterCache } from './grading.js';
import { clearCourseZoneCache } from './courseTime.js';
import { clearTemplateVariants } from './documentSignals.js';
import { registerOverrideTools } from './tools/overrides.js';
import { registerQuizExtensionTools } from './tools/quizExtensions.js';
import { registerCourseSettingsTools } from './tools/courseSettings.js';
import { registerCourseCopyTools } from './tools/courseCopy.js';
import { registerCalendarTools } from './tools/calendar.js';
import { registerLatePolicyTools } from './tools/latePolicy.js';
import { registerAssignmentExtensionTools } from './tools/assignmentExtensions.js';
import { registerPeerReviewTools } from './tools/peerReviews.js';
import { NewQuizzesLtiClient } from './newQuizzesLti.js';
import { registerNewQuizItemBankTools } from './tools/newQuizItemBanks.js';
import { registerNewQuizGradingTools } from './tools/newQuizGrading.js';
// Load environment variables
dotenv.config();

// Single source of truth for the version. Hardcoding it here let the server
// report 1.2.0 while the package and the extension manifest both said 1.4.0,
// which makes it impossible to tell which build is actually running.
// Resolves to the package root from both dist/ (packaged) and src/ (tsx dev).
const require = createRequire(import.meta.url);
const { version: VERSION } = require("../package.json") as { version: string };

// Create the MCP server
const server = new McpServer({
  name: "Canvas MCP Server",
  version: VERSION
});

// Tool: get-server-version — lets you confirm which build a client has loaded
// without guessing from tool behaviour.
server.tool(
  "get-server-version",
  "Report the version of this Canvas MCP server build. Use it to confirm which build a client has actually loaded after installing or upgrading the extension.",
  {},
  { readOnlyHint: true },
  async () => ({
    content: [{ type: "text", text: `Canvas MCP Server v${VERSION}` }]
  })
);

// Read configuration from environment variables
const config: CanvasConfig = {
  apiToken: process.env.CANVAS_API_TOKEN || "",
  baseUrl: process.env.CANVAS_BASE_URL || "https://fhict.instructure.com",
  enableItemBanks: itemBanksEnabled(),
};

// Validate configuration
if (!config.apiToken) {
  console.error("Error: CANVAS_API_TOKEN environment variable is required");
  process.exit(1);
}

// Create the CanvasClient instance
const canvas = new CanvasClient(config.baseUrl, config.apiToken);

// Assigned below only when the item bank flag is on. Declared here so
// refresh-canvas-data can clear its cached LTI launch too — the handler runs
// long after this line, so it sees whatever the flag decided.
let itemBanks: NewQuizzesLtiClient | undefined;

// Tool: refresh-canvas-data — the only way to defeat the read cache.
//
// Reads are cached for 60 seconds without any network call, then revalidated
// with an ETag. Write tools invalidate what they touch, so edits made THROUGH
// this server are always reflected. Edits made anywhere else are not, and a
// stale read looks exactly like the thing not existing — this cost a wrong
// conclusion about the Canvas API during the 1.14 work.
//
// No read tool can force a refresh on its own: parameters that only change
// formatting (list-new-quiz-items' `full`) share a cache key with the plain
// call and are not a way around it.
server.tool(
  "refresh-canvas-data",
  "Discard everything this server has cached from Canvas, so the next read fetches fresh data. "
  + "Use it when Canvas was changed somewhere other than this conversation — you edited a quiz or page "
  + "in the Canvas UI, a co-teacher changed something, or a long-running job (course copy, assignment "
  + "duplication) has finished — and a read still shows the old state. Changes made by this server's own "
  + "tools do not need it. Harmless to call: it only discards cached copies, never Canvas data.",
  {},
  { readOnlyHint: true },
  async () => {
    const dropped = canvas.clearCache();
    itemBanks?.clearSessions();
    // Process-lifetime caches of their own: a roster that outlives a drop/add,
    // and a course time zone, both of which the grading tools reuse per call.
    clearRosterCache();
    clearCourseZoneCache();
    clearTemplateVariants();
    return {
      content: [{
        type: "text",
        text: dropped === 0
          ? "Nothing was cached, so reads were already going to hit Canvas directly."
          : `Discarded ${dropped} cached response(s). The next read of each will fetch fresh data from Canvas.`
      }]
    };
  }
);

// The private New Quizzes API client, when the operator opts in. Created up
// front because the New Quiz tools use it for stimuli as well as item banks.
if (config.enableItemBanks) {
  itemBanks = new NewQuizzesLtiClient(canvas, config.baseUrl, config.apiToken);
}

// Register course-related tools
registerCourseTools(server, canvas);
registerStudentTools(server, canvas);
registerAssignmentTools(server, canvas);
registerAssignmentGroupTools(server, canvas);
registerModuleTools(server, canvas);
registerPageTools(server, canvas);
registerSectionTools(server, canvas);
registerSubmissionTools(server, canvas);
registerRubricTools(server, canvas);
registerPrompts(server, canvas);
registerQuizTools(server, canvas);
registerQuizResultTools(server, canvas);
registerQuestionBankTools(server, canvas);
registerEportfolioTools(server, canvas);
registerTodoTools(server, canvas);
registerNewQuizTools(server, canvas, itemBanks);
registerGradeTools(server, canvas);
registerConversationTools(server, canvas);
registerFileTools(server, canvas);
registerOutcomeTools(server, canvas);
registerGradingTools(server, canvas);
registerGradingPracticeTools(server, canvas);
registerOverrideTools(server, canvas);
registerQuizExtensionTools(server, canvas);
registerCourseSettingsTools(server, canvas);
registerCourseCopyTools(server, canvas);
registerCalendarTools(server, canvas);
registerLatePolicyTools(server, canvas);
registerAssignmentExtensionTools(server, canvas);
registerPeerReviewTools(server, canvas);

// New Quizzes item banks — registered only when the operator opts in, because
// they are the one part of this server that calls a private, undocumented
// Instructure API rather than Canvas's. Off by default means a stock install
// never touches those hosts, and the tool list stays honest about what it can
// actually do: a tool that is present but always errors is worse than absent.
if (itemBanks) registerNewQuizItemBankTools(server, itemBanks);
if (itemBanks) registerNewQuizGradingTools(server, canvas, itemBanks);

// Start the server
async function startServer() {
  try {
    console.error("Starting Canvas MCP Server...");
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("Canvas MCP Server running on stdio");
  } catch (error) {
  console.error("Fatal error:", error);
  process.exit(1);
  }
}

startServer();