import sys,unittest
sys.path.insert(0,'scripts')
import host_traffic_switch as switch
class TrafficSwitchTest(unittest.TestCase):
 def test_candidate_only_switches_port_and_adds_observation(self):
  original=b'    add_header X-Content-Type-Options "nosniff" always;\n        proxy_pass http://127.0.0.1:5588;\n'
  token='a'*32
  self.assertEqual(switch.nginx_candidate(original,token),b'    add_header X-Content-Type-Options "nosniff" always;\n    add_header X-Reader-Cutover '+b'a'*32+b' always;\n        proxy_pass http://127.0.0.1:5589;\n        proxy_hide_header X-Reader-Cutover;\n')
  with self.assertRaises(RuntimeError):switch.nginx_candidate(original+original,token)
  with self.assertRaises(RuntimeError):switch.nginx_candidate(original,'not-a-token')
if __name__=='__main__':unittest.main()
