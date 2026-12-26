#!/usr/bin/env python3
"""A small no-tools Hermes model probe; never prints model responses or keys."""
import contextlib
import os
import sys

sys.path.insert(0, '/root/.hermes/hermes-agent')
from hermes_cli.config import load_config_readonly
from hermes_cli.runtime_provider import resolve_runtime_provider
from openai import OpenAI

cfg = load_config_readonly()
model_cfg = cfg.get('model') or {}
model = model_cfg if isinstance(model_cfg, str) else model_cfg.get('default') or model_cfg.get('model') or model_cfg.get('name')
provider = None if isinstance(model_cfg, str) else model_cfg.get('provider')
if not model:
    raise RuntimeError('model_not_configured')
runtime = resolve_runtime_provider(requested=provider, target_model=model)
if runtime.get('api_mode') != 'chat_completions':
    raise RuntimeError('unsupported_model_api')
with open(os.devnull, 'w') as null, contextlib.redirect_stdout(null), contextlib.redirect_stderr(null):
    response = OpenAI(api_key=runtime.get('api_key'), base_url=runtime.get('base_url'), timeout=45, max_retries=0).chat.completions.create(model=model, messages=[{'role':'user','content':'Return only a JSON object with ok=true.'}], max_tokens=128)
if not response.choices or not response.choices[0].message.content:
    raise RuntimeError('model_empty_response')
print('model_ok zero_tools=true')
