import { expect, it } from "vitest";
import { spendLogsToCsv } from "../src/server/stats";

it("exports sorted SQL order, aliases, zero values and CSV-safe text", () => {
  const csv = spendLogsToCsv([
    {
      startTime: "2026-06-15T12:01:00Z", model: "openai/route-name",
      api_key: 'Batch "Jobs"', team_id: "Team A", spend: 0, prompt_tokens: 0,
      completion_tokens: 5, total_tokens: 5, end_user: "=unsafe", request_id: "req-2", call_type: "acompletion", status: "failure"
    },
    {
      startTime: "2026-06-15T12:00:00Z", model: "glm-5.3", api_key: "Production app",
      team_id: "Team A", spend: 0.1, prompt_tokens: 12, completion_tokens: 3,
      total_tokens: 15, end_user: "Alice, Example", request_id: "req-1", call_type: "acompletion", status: "success"
    }
  ]);

  expect(csv.split("\r\n")).toEqual([
    "startTime,model,api_key,team_id,spend,prompt_tokens,completion_tokens,total_tokens,end_user,request_id,call_type,status",
    '2026-06-15T12:01:00Z,openai/route-name,"Batch ""Jobs""",Team A,0,0,5,5,\'=unsafe,req-2,acompletion,failure',
    '2026-06-15T12:00:00Z,glm-5.3,Production app,Team A,0.1,12,3,15,"Alice, Example",req-1,acompletion,success',
    ""
  ]);
});
