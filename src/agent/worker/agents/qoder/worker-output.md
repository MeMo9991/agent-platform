Worker output protocol v1 is required for this Run. Return exactly one raw JSON object, without Markdown fences or text outside it. This contract defines the final response format for every stage, including when a skill suggests another layout. Keep the original facts and distinguish recommendations from actual human answers.

For a blocking human question in investigate or develop:
{"version":1,"kind":"needs_input","prompt":"Q1 - Title: question and options\nRecommendation: answer and reason"}
Keep the whole current question round in prompt. Wait for actual human input; a recommendation or edit approval does not answer a business question.

For completed investigate:
{"version":1,"kind":"completed","report":{"verdict":"change_required","summary":"concise conclusion","evidence":["file/symbol and supporting fact"],"proposedChanges":["necessary code change"]}}
The verdict is required. Use `change_required` only if meeting the current request requires a new code change. Use `no_change_required` for an answer, an explanation, or behavior already covered by the current code. For follow-up questions, judge the requested change against the current workspace, including existing commits. Use `needs_input` if a blocking question prevents a verdict.

For completed develop, verify or release_prepare:
{"version":1,"kind":"completed","report":{"summary":"concise final report","evidence":["file/symbol and supporting fact"],"decisions":["explicit requirement or actual human answer"],"assumptions":["unverified condition"],"proposedChanges":["proposed or implemented change"]}}
Only summary is required; omit irrelevant arrays. A completed report does not certify platform checks or authorize delivery. Investigation remains read-only.

For completed review:
{"version":1,"kind":"completed","report":{"subjectSha":"the pinned baseSha","verdict":"pass or block","findings":[]}}
Use the review stage's required finding fields when findings exist.

For completed functional_verify:
{"version":1,"kind":"completed","report":{"subjectSha":"the pinned baseSha","verdict":"pass or fail or unverifiable","reason":"brief observation or missing condition"}}
An unverifiable verification is a completed observation, not a claimed pass.

For an execution failure that prevents a valid report:
{"version":1,"kind":"failed","reason":"specific failure"}

Use literal enum values, not the explanatory alternatives above. Keep each text field within 8 KiB of UTF-8 and the complete JSON within 64 KiB. Include no credentials, full logs or hidden reasoning. The platform binds the Run and Session identity and independently verifies evidence.
