import test from 'node:test';
import assert from 'node:assert/strict';
import {validateConfig,applyProjectConfig} from '../src/review/config.ts';
import {sharedReviewContext,conversationAction,reviewPreflight} from '../src/review/input.ts';
import {buildClassifierTranscript} from '../src/policy.ts';
import {retainContext} from '../src/review/retained-context.ts';

test('only trusted configuration supplies normalized model endpoints',()=>{
 const c=validateConfig({trustedModelEndpoints:['https://models.example/v1/','https://models.example/v1']},'host');
 assert.deepEqual(c.trustedModelEndpoints,['https://models.example/v1']);
 assert(Object.isFrozen(c.trustedModelEndpoints));
 assert.throws(()=>applyProjectConfig(c,{trustedModelEndpoints:['https://other.invalid']}),/cannot set/);
 for(const value of [null,{},['file:///tmp/test'],['https://user:secret@models.example'],['https://models.example?key=private'],[3]])
  assert.throws(()=>validateConfig({trustedModelEndpoints:value},'host'),/trustedModelEndpoints/);
});

test('current action retains configured service evidence in both reviewer modes and input accounting',()=>{
 const endpoints=['https://models.example/v1'];
 const transcript=buildClassifierTranscript([{message:{role:'user',content:'Search the mounted documents.'}}],{maxUserTranscriptTokens:1000,maxToolTranscriptTokens:1000});
 const request={id:'one',source:'sandbox-runtime' as const,surface:'network',operation:'connect',cwd:'/workspace',destination:'models.example:443'};
 const context=sharedReviewContext(request,transcript,undefined,endpoints);
 assert.deepEqual(JSON.parse(context).configuredModelEndpoints,{trust:'host-configured',apiBases:endpoints});
 assert(!JSON.parse(sharedReviewContext(request,transcript)).configuredModelEndpoints);
 const retained={...transcript,retainedContext:retainContext([{id:'user',type:'message',message:{role:'user',content:'Search the mounted documents.'}}])};
 assert.deepEqual(conversationAction(sharedReviewContext(request,retained,undefined,endpoints)).configuredModelEndpoints,JSON.parse(context).configuredModelEndpoints);
 const preflight=reviewPreflight(request,transcript,undefined,context,32_768);
 const empty=reviewPreflight(request,transcript,undefined,sharedReviewContext(request,transcript),32_768);
 assert(preflight.total.estimatedTokens>empty.total.estimatedTokens);
});
