import assert from "node:assert/strict";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";
import type {ExtensionAPI, ExtensionToolContext, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {parsePiSandboxConfig} from "../src/config.ts";
import {protectedGrep,registerProtectedGrep} from "../src/grep.ts";

const broker = {modulePath:join(dirname(fileURLToPath(import.meta.url)),"fixtures/grep-result-broker.mjs"),execArgv:[]};

test("managed grep keeps Unicode, a read-only policy and native activation; worker failures never fall back",async()=>{
  const cwd=mkdtempSync(join(tmpdir(),"pi-grep-contract-"));
  const config=parsePiSandboxConfig({filesystem:{credentialRoots:[cwd]}});
  const tool=await protectedGrep(cwd,{broker},()=>config);
  const ctx={cwd} as ExtensionToolContext;
  writeFileSync(join(cwd,"canary.txt"),"FALLBACK_MUST_NOT_RUN");
  try {
    writeFileSync(join(cwd,"broker-case"),"unicode");
    const result=await tool.execute("grep",{pattern:"FALLBACK_MUST_NOT_RUN"},undefined,undefined,ctx);
    assert.equal(result.content[0]?.type,"text");
    assert.match(JSON.stringify(result),/café 😀/);
    const filesystem=(result as unknown as {filesystem:{allowWrite:string[]}}).filesystem;
    assert(filesystem.allowWrite.includes("/dev/null"));
    assert(!filesystem.allowWrite.includes(cwd));
    for (const [mode,message] of [["failure",/exit 23.*Synthetic isolated search failed/],["malformed",/unreadable result/]] as const) {
      writeFileSync(join(cwd,"broker-case"),mode);
      await assert.rejects(tool.execute("grep",{pattern:"FALLBACK_MUST_NOT_RUN"},undefined,undefined,ctx),message);
    }
    writeFileSync(join(cwd,"broker-case"),"wait");
    const controller=new AbortController();
    const operation=tool.execute("grep",{pattern:"anything"},controller.signal,undefined,ctx);
    controller.abort(); await assert.rejects(operation,/aborted/);
  } finally {rmSync(cwd,{recursive:true,force:true});}
});

test("managed grep opt-in registers no Bash tool and leaves unconfigured installations unchanged",async()=>{
  const tools:ToolDefinition[]=[];
  const pi={registerTool:(tool:ToolDefinition)=>tools.push(tool)} as unknown as ExtensionAPI;
  await registerProtectedGrep(pi,undefined,"/workspace",()=>parsePiSandboxConfig({}));
  assert.equal(tools.length,0);
  await registerProtectedGrep(pi,undefined,"/workspace",()=>parsePiSandboxConfig({filesystem:{credentialRoots:["/workspace"]}}));
  assert.deepEqual(tools.map(tool=>tool.name),["grep"]);
  assert.equal(tools[0]?.defaultActive,false);
});
