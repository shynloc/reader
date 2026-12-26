#!/usr/bin/env python3
import sys
sys.path.insert(0, '/opt/reader-workbench/integration/hermes')
from scheduler_trigger import run
sys.exit(run('reader-digest'))
