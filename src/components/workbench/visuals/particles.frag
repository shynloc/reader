precision highp float;
uniform float uTime,uRatio;
uniform vec2 uResolution;
varying float vOpacity,vShade,vGlint;
void main(){
  float d=length(gl_PointCoord-.5)*2.;
  if(d>1.)discard;
  float core=exp(-d*d*4.6);
  float halo=pow(1.-d,2.)*.30;
  // Every fragment at a screen position uses the same spectrum, so overlapping
  // blue and orange points cannot blend into the violet the owner dislikes.
  vec2 p=(gl_FragCoord.xy/(uResolution*uRatio)-.5)*vec2(uResolution.x/uResolution.y,1.);
  float seam=p.x+.08*sin(p.y*2.4+uTime*.025);
  vec3 blue=mix(vec3(0.,.075,.60),vec3(.015,.20,.95),vShade);
  vec3 ember=mix(vec3(1.,.028,.012),vec3(1.,.31,.018),vShade);
  vec3 color=mix(blue,ember,step(0.,seam));
  float neutral=1.-smoothstep(0.,.022,abs(seam));
  color=mix(color,vec3(.97,.96,.93),max(neutral*.78,vGlint*.82));
  gl_FragColor=vec4(color,clamp((core+halo)*vOpacity*(1.-neutral*.25),0.,.92));
}
