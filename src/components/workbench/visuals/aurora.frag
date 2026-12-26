precision highp float;
varying vec2 vUv;
uniform float uTime,uSeed,uIntensity;
uniform vec2 uResolution,uPointer;
uniform vec4 uShape;
void main(){
  vec2 p=(vUv-.5)*vec2(uResolution.x/uResolution.y,1.);
  p+=uPointer*.025;
  vec3 c=vec3(.008,.011,.018);
  // Separate the spectra through a dark seam instead of adding blue to red.
  float seam=p.x+.10*sin(p.y*2.4+uTime*.035+uSeed);
  float cool=1.-smoothstep(-.12,-.015,seam);
  float warm=smoothstep(.015,.12,seam);
  float blueGlow=exp(-length((p-vec2(-.5,.2))*vec2(1.,1.5))*2.5);
  float heatGlow=exp(-length((p-vec2(.6,.1))*vec2(1.1,1.5))*3.1);
  c+=vec3(.0,.025,.21)*blueGlow*cool*uIntensity;
  c+=vec3(.13,.021,.004)*heatGlow*warm*uIntensity;
  for(int i=0;i<3;i++){
    float f=float(i),a=.5+f*.73+uShape.x*.2;
    vec2 q=mat2(cos(a),-sin(a),sin(a),cos(a))*p;
    float bend=sin(q.x*1.7+uTime*.065+f*2.1+uSeed)*.19;
    float d=abs(q.y-bend+(f-1.)*.18);
    float beam=exp(-d*150.)*.04+exp(-d*24.)*.014;
    vec3 tint=vec3(.01,.16,1.)*cool+vec3(1.,.16,.01)*warm;
    c+=tint*beam*uIntensity;
  }
  gl_FragColor=vec4(c,1.);
}
