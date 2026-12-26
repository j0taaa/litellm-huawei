from huawei_litellm.prompt_skills import apply_prompt_skills
from huawei_proxy_transport import proxy_metadata

POLICY = {"huawei_prompt_skills": {"skills": [
    {"id": "format", "name": "Format", "instructions": "Return a table."}
]}}


def test_structured_input_updates_only_the_last_user_text():
    first = {"type": "input_text", "text": "first"}
    last = {"type": "input_text", "text": "second"}
    data = {"input": [{"role": "user", "content": [first, last]}]}
    apply_prompt_skills(data, POLICY)
    assert first["text"] == "first"
    assert last["text"] == "second\n\nAvailable built-in skills for this request:\n- Format (key): Return a table."
    assert proxy_metadata(data)["huawei_prompt_skills_applied"][0]["id"] == "format"


def test_no_applied_metadata_when_input_is_unsupported():
    data = {"input": [{"type": "function_call_output", "output": "ok"}]}
    apply_prompt_skills(data, POLICY)
    assert "huawei_prompt_skills_applied" not in proxy_metadata(data)
