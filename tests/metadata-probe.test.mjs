import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  parsePbtxtTitle,
  extractWorkspaceLabel,
  readConversationSummaries,
} from "../scripts/metadata-probe.mjs";

test("parsePbtxtTitle decodes UTF-8 and octal-escaped proto text titles", () => {
  assert.equal(parsePbtxtTitle('title:"记忆插件" last_user_view_time:{seconds:1}'), "记忆插件");
  assert.equal(
    parsePbtxtTitle('title:"\\344\\270\\255\\346\\226\\207\\346\\240\\207\\351\\242\\230"'),
    "中文标题",
  );
  assert.equal(parsePbtxtTitle('title:"Plugin To Detect \\"Drop\\""'), 'Plugin To Detect "Drop"');
});

test("extractWorkspaceLabel decodes file URIs cleanly", () => {
  assert.equal(extractWorkspaceLabel('["file:///e%3A/mobile%20saved/html_reader"]'), "html_reader");
  assert.equal(extractWorkspaceLabel('["file:///d%3A/karatsuba"]'), "karatsuba");
  assert.equal(extractWorkspaceLabel(""), "");
});

test("readConversationSummaries reads SQLite summaries and overlays annotation titles", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sw-meta-"));
  const dbPath = path.join(dir, "conversation_summaries.db");
  const annDir = path.join(dir, "annotations");
  fs.mkdirSync(annDir, { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      status text NOT NULL DEFAULT "",
      workspace_uris text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      last_user_input_time datetime NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "c-root",
    "Auto Title",
    "Auto Title",
    "CASCADE_RUN_STATUS_RUNNING",
    '["file:///e%3A/projects/my_app"]',
    "",
    0,
    "2026-12-20 02:11:15.500000+00:00",
    "2026-12-20 02:10:50.000000+00:00",
  );
  db.prepare(
    `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "c-sub",
    "",
    "",
    "CASCADE_RUN_STATUS_IDLE",
    "",
    "c-root",
    1,
    "2026-12-20 02:11:00.000000+00:00",
    "0001-01-01 00:00:00+00:00",
  );
  db.close();

  fs.writeFileSync(path.join(annDir, "c-root.pbtxt"), 'title:"自定义中文标题"', "utf8");

  const map = readConversationSummaries({ summariesDbPath: dbPath, annotationsDir: annDir });
  assert.equal(map.get("c-root").title, "自定义中文标题");
  assert.equal(map.get("c-root").isRunning, true);
  assert.equal(map.get("c-root").workspaceLabel, "my_app");
  assert.ok(map.get("c-root").lastUserInputAt > 0);
  assert.equal(map.get("c-sub").isSubagent, true);
  assert.equal(map.get("c-sub").parentConversationId, "c-root");
  assert.equal(map.get("c-sub").isIdle, true);

  fs.rmSync(dir, { recursive: true, force: true });
});
