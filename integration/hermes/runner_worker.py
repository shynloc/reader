#!/usr/bin/env python3
"""Fixed, non-interactive reading-list worker; credentials arrive only by FD."""
import json
import os
import sys
import client as bridge
import reading_list


def main():
    parser=bridge.SafeParser(description=__doc__)
    parser.add_argument('--credentials-fd',required=True,type=int)
    parser.add_argument('--date',required=True);parser.add_argument('--topic',required=True);parser.add_argument('--output',required=True)
    args=parser.parse_args();destination=None
    try:
        chunks=[];total=0
        with os.fdopen(args.credentials_fd,'rb',closefd=True) as fd:
            while True:
                chunk=fd.read(4097-total)
                if not chunk:break
                chunks.append(chunk);total+=len(chunk)
                if total>4096:raise ValueError('oversize')
        value=json.loads(b''.join(chunks).decode('utf-8'))
        if not isinstance(value,dict) or set(value)!={'base_url','token','timeout_seconds'}:raise ValueError('invalid')
        token=value['token'];timeout=bridge.bounded_integer(value['timeout_seconds'],1,60,'invalid_timeout')
        if not isinstance(token,str) or not token.startswith('rwb_'):raise ValueError('invalid')
        date,topic=bridge.business_date(args.date),reading_list.topic_value(args.topic)
        destination=reading_list.open_destination(args.output)
        client=bridge.WorkbenchClient(value['base_url'],token,timeout)
        result=reading_list.make_list(client,date,topic)
        reading_list.write_private(destination,bridge.redact(result,token))
        return 0
    except Exception:
        return 1
    finally:
        if destination is not None:os.close(destination[0])


if __name__=='__main__':sys.exit(main())
