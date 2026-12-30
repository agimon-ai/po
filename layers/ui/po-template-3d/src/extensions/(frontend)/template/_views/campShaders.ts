export const vertex = `layout(location=0) in vec3 point;
layout(location=1) in vec3 paint;

layout(location=2) in vec3 center;
layout(location=3) in vec3 radii;
layout(location=4) in vec3 tint;
layout(location=5) in vec2 rot;

uniform vec4 view;
uniform vec2 offset;
uniform float time;
uniform bool actor;

out vec3 rgb,pos,vNormal;
out float lamp;

mat2 turn(float a){
  return mat2(cos(a),sin(a),-sin(a),cos(a));
}

void main(){
  vec3 p=point;
  rgb=paint;
  vNormal=vec3(0.,1.,0.);
  lamp=0.;
  if(actor){
    p*=radii;
    p.xy=turn(rot.y)*p.xy;
    p.xz=turn(-rot.x)*p.xz;
    p+=center;
    vec3 n=point/max(radii,vec3(.001));
    n.xy=turn(rot.y)*n.xy;
    n.xz=turn(-rot.x)*n.xz;
    vNormal=normalize(n);
    rgb=tint;
    // Emissive actors: campfire flames, embers, string lights, 3D firefly handoff arcs, attention beacons, and click sparkles.
    bool flameOrEmber=tint.r>.94&&tint.g>.36&&tint.b<.68&&(length(center.xz)<1.15||center.y>1.65||max(radii.x,radii.y)<.11);
    bool jadeSpark=tint.g>.78&&tint.r>.55&&tint.b<.68&&((max(radii.x,radii.y)<.068&&center.y>.75)||center.y>1.65);
    bool worldLantern=center.y>1.65&&tint.r>.92&&tint.g>.58&&tint.b<.74;
    if(flameOrEmber||worldLantern) lamp=1.;
    else if(jadeSpark) lamp=.92;
  }
  else {
    // Organic breeze sway on high eucalyptus canopies and low ground grass tufts (never solid moss caps or shrubs).
    if(p.y>2.25&&paint.g>paint.r*.95){
      float sway=sin(time*1.35+p.z*.65+p.x*.35)+.4*sin(time*2.4+p.x*.85);
      p.x+=.038*sway*(p.y-2.0);
      p.z+=.020*cos(time*1.15+p.x*.5)*(p.y-2.0);
    }else if(p.y>.10&&p.y<.52&&paint.g>paint.b*1.15&&paint.g>paint.r*.92){
      p.x+=.026*sin(time*2.0+p.x*1.7+p.z*1.3)*(p.y-.08);
    }
    // World emissives: campfire inner flames (with live organic flicker!) and warm brass lantern glass.
    bool campFlame=length(p.xz)<.62&&p.y>.12&&paint.r>.85&&paint.g>.22&&paint.b<.55;
    bool lantern=paint.r>.96&&paint.g>.74&&paint.b<.46&&p.y>.14&&length(p.xz)>=.62;
    if(campFlame){
      lamp=1.;
      float hFactor=max(0.,p.y-.14);
      p.x+=.055*sin(time*7.2+p.y*5.5+p.z*4.)*hFactor;
      p.z+=.045*cos(time*6.4+p.y*4.8-p.x*4.)*hFactor;
      p.y+=.08*sin(time*9.1+p.x*3.2)*hFactor;
    }
    else if(lantern) lamp=.82;
  }

  float z=dot(p.xz,view.yx);
  // Recover the camera-relative depth from the same translation as screen Y.
  // Each fire has its own local origin, but all share one depth buffer.
  float cameraZ=z-2.*offset.y/view.w;
  gl_Position=vec4(dot(p.xz,vec2(view.x,-view.y))*view.z+offset.x,
                   (p.y*.866-cameraZ*.5)*view.w,-(cameraZ*.866+p.y*.5)/max(128.,2.2/view.w),1.);
  pos=p;
}
`;

export const frag = `precision highp float;
in vec3 rgb,pos,vNormal;
in float lamp;
uniform float time,dusk;
uniform vec2 size;
uniform bool actor;
out vec4 color;

void main(){
  vec3 c=rgb;
  vec3 fn=cross(dFdx(pos),dFdy(pos));
  vec3 N=actor?normalize(vNormal):(length(fn)>1e-6?normalize(fn):vec3(0.,1.,0.));
  if(!actor && !gl_FrontFacing) N=-N;
  float r=length(pos.xz);
  float flicker=1.+.07*sin(time*8.5)+.04*sin(time*16.3);
  float fire=flicker*exp(-.145*r*r);
  float glow=exp(-.38*pow(abs(pos.z+5.25),2.)-.13*pos.x*pos.x);

  vec2 uv=gl_FragCoord.xy/size-.5;
  vec3 sunDir=normalize(mix(vec3(-.55,.82,.48),vec3(-.68,.42,.56),dusk));
  float ndl=dot(N,sunDir);
  float toon=smoothstep(-.2,.15,ndl)*.55+.45*max(0.,ndl);
  float skyFill=.5+.5*N.y;

  if(!actor){
    if(pos.y<.04){
      float dust=fract(52.982*fract(dot(floor(pos.xz*82.),vec2(.06711,.005837))));
      c*=.955+.064*dust+.029*cos(pos.z*3.+sin(pos.x*2.));
      for(int j = 0; j < 2; j++){
        vec2 d=(pos.xz-vec2(j==0?-3.5:4.5,-5.1))/vec2(2.6,1.47);
        c*=.76+.24*smoothstep(.85,1.,length(d));
      }
      c*=1.-.18*exp(-.23*pow(abs(pos.x-.15),2.)-5.*pow(abs(abs(pos.z)-1.46),2.));
    }
    c*=mix(.68,1.12,toon)*(.88+.16*skyFill);
  }else{
    vec3 toFire=normalize(vec3(-pos.x,1.1-pos.y,-pos.z));
    float bounce=max(0.,dot(N,toFire))*exp(-.05*r*r);
    float rim=pow(1.-abs(dot(N,normalize(vec3(.2,.6,.77)))),2.6);
    c=c*(.64+.40*toon+.1*skyFill)+.08*pow(max(0.,ndl),8.)
      +(c+.12)*vec3(.55,.26,.07)*bounce+rim*mix(vec3(.24,.18,.11),vec3(.22,.28,.48),dusk);
  }

  vec3 day=c*vec3(1.02,.96,.92)+vec3(.16,.07,.02)*fire;
  float halo=exp(-.048*r*r);
  float canopy=exp(-.16*pow(abs(abs(pos.x)-6.),2.)-.21*pos.z*pos.z);
  vec3 evening=c*vec3(.44,.38,.58)+vec3(.024,.022,.072)
    +(c+.07)*vec3(.92,.54,.19)*(fire*.82+glow*.68+halo*.42+canopy*.5);
  if(actor) evening=mix(evening,c,.45);
  vec3 finalColor=mix(day,evening,dusk);
  finalColor+=vec3(.14,.056,.014)*halo;
  finalColor=mix(finalColor,rgb*1.38,lamp);
  finalColor*=1.-.45*dot(uv,uv);
  color=vec4(finalColor,1.);
}
`;
