import { isSignatureCamp, tile, campCapacity, planCamp, type CampModel } from '../_domain/campPlacement';
import { vertex } from './campShaders';
import {
  campEffects,
  crewMesh,
  crewPose,
  worldEffects,
  type CampHandoffArc,
  type CampSparkBurst,
  type CrewPose,
  type WorldCampSignal,
} from './crewMesh';
import {
  campFestoonsFor,
  campSeedValue,
  clearing,
  firelight,
  outbackBushland,
  worldBridgesMesh,
} from './JourneySceneArt';
import type { Room } from './studioScene';

export interface CampFxInput {
  cursor?: { x: number; z: number } | null;
  hoveredId?: string | null;
  hoveredCampSite?: string | null;
  stoke?: number;
  stokeSite?: string | null;
  reacts?: ReadonlyMap<string, number>;
  handoffs?: readonly { fromId: string; toId: string; progress: number; tone?: 'gold' | 'jade' | 'ember' }[];
  bursts?: readonly {
    id?: string;
    x?: number;
    y?: number;
    z?: number;
    age: number;
    tone?: 'gold' | 'jade' | 'ember';
  }[];
}

const postVertex = `layout(location=0) in vec2 aPos;
out vec2 vUv;
void main(){
  vUv=aPos*.5+.5;
  gl_Position=vec4(aPos,0.,1.);
}
`;

const brightFrag = `precision highp float;
in vec2 vUv;
uniform sampler2D src;
out vec4 color;
void main(){
  vec3 c=texture(src,vUv).rgb;
  float peak=max(c.r,max(c.g,c.b));
  float lum=dot(c,vec3(.2126,.7152,.0722));
  // Extract warm emissives (campfire flames, embers, festoon bulbs, fireflies, porch & jetty lanterns).
  float warm=smoothstep(.88,1.04,peak)*smoothstep(.68,1.00,lum+.14);
  color=vec4(c*warm,1.);
}
`;

const blurFrag = `precision highp float;
in vec2 vUv;
uniform sampler2D src;
uniform vec2 stepDir;
out vec4 color;
void main(){
  vec3 sum=texture(src,vUv).rgb*.227027;
  sum+=(texture(src,vUv+stepDir*1.3846).rgb+texture(src,vUv-stepDir*1.3846).rgb)*.316216;
  sum+=(texture(src,vUv+stepDir*3.2308).rgb+texture(src,vUv-stepDir*3.2308).rgb)*.070270;
  color=vec4(sum,1.);
}
`;

const compositeFrag = `precision highp float;
in vec2 vUv;
uniform sampler2D sceneTex,bloomTex;
uniform float dusk;
out vec4 color;
vec3 aces(vec3 x){
  return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.);
}
void main(){
  vec3 scene=texture(sceneTex,vUv).rgb;
  vec3 bloom=texture(bloomTex,vUv).rgb;
  float glowStrength=mix(.22,.54,smoothstep(.12,.82,dusk));
  vec3 col=scene+bloom*glowStrength;
  // Filmic highlight roll-off that preserves warm Uluru earth tones and deep moonlit Bushnight shadows.
  col=mix(col,aces(col*1.12),.46);
  color=vec4(clamp(col,0.,1.),1.);
}
`;

function sphereMesh() {
  const sphere: number[] = [];
  const segU = 24,
    segV = 16;
  function point(i: number, j: number) {
    const u = (i * 2 * Math.PI) / segU,
      v = (j * Math.PI) / segV;
    sphere.push(Math.cos(u) * Math.sin(v), Math.cos(v), Math.sin(u) * Math.sin(v));
  }
  for (let i = 0; i < segU; i++)
    for (let j = 0; j < segV; j++) {
      point(i, j);
      point(i + 1, j);
      point(i, j + 1);
      point(i, j + 1);
      point(i + 1, j);
      point(i + 1, j + 1);
    }
  return new Float32Array(sphere);
}

// Each camp is drawn in its own fire-centred coordinate system.
export function posedCrew(
  { crew, angle, focus, reducedMotion }: Room,
  seconds: number,
  speaking: boolean,
  layout?: CampModel,
  previous?: Map<string, CrewPose>,
  next?: Map<string, CrewPose>,
) {
  if (reducedMotion) seconds = 0;
  const parts = [crewMesh([], angle, null, seconds, false, false, layout?.tents)];
  crew.forEach((actor, i) => {
    if (!actor.name || actor.name === 'Portrait') return;
    const last = actor.id && !reducedMotion ? previous?.get(actor.id) : undefined;
    const pose = crewPose(actor, angle, focus === i, speaking, seconds, last);
    if (actor.id) next?.set(actor.id, pose);
    const model = crewMesh([actor], angle, focus === i ? 0 : null, seconds, true, speaking, undefined, pose);
    // Natural Animal-Crossing / diorama scale so tents, Ghost Gums, billabongs & mesas feel monumental around the critters!
    const actorScale = 0.68;
    const width = (actor.name === 'Mira' ? 1 : actor.name === 'Pip' ? 1.06 : 1.1) * actorScale;
    const anchorX = pose.x;
    const anchorY = pose.y;
    const anchorZ = pose.z;
    for (let j = 0; j < model.length; j += 11) {
      model[j] = anchorX + (model[j] - anchorX) * width;
      model[j + 1] = anchorY + (model[j + 1] - anchorY) * actorScale;
      model[j + 2] = anchorZ + (model[j + 2] - anchorZ) * width;
      model[j + 3] *= width;
      model[j + 4] *= actorScale;
      model[j + 5] *= width;
    }
    parts.push(model);
  });
  const instances = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let start = 0;
  for (const part of parts) {
    instances.set(part, start);
    start += part.length;
  }
  return instances;
}

export function createJourneyRenderer(gl: WebGL2RenderingContext) {
  const programs = new Set<WebGLProgram>();
  const arrays = new Set<WebGLVertexArrayObject>();
  const buffers = new Set<WebGLBuffer>();
  const textures = new Set<WebGLTexture>();
  const framebuffers = new Set<WebGLFramebuffer>();
  const renderbuffers = new Set<WebGLRenderbuffer>();

  function dispose() {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.useProgram(null);
    for (const vao of arrays) gl.deleteVertexArray(vao);
    for (const buffer of buffers) gl.deleteBuffer(buffer);
    for (const tex of textures) gl.deleteTexture(tex);
    for (const fb of framebuffers) gl.deleteFramebuffer(fb);
    for (const rb of renderbuffers) gl.deleteRenderbuffer(rb);
    for (const prog of programs) gl.deleteProgram(prog);
  }

  function compileProgram(vsSource: string, fsSource: string) {
    const prog = gl.createProgram();
    if (!prog) throw new Error('Cannot allocate WebGL program');
    programs.add(prog);
    function attach(type: number, source: string) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('Cannot allocate shader');
      try {
        gl.shaderSource(shader, '#version 300 es\n' + source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
          throw new Error(gl.getShaderInfoLog(shader) ?? 'Shader compilation failed');
        gl.attachShader(prog!, shader);
      } finally {
        gl.deleteShader(shader);
      }
    }
    attach(gl.VERTEX_SHADER, vsSource);
    attach(gl.FRAGMENT_SHADER, fsSource);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS))
      throw new Error(gl.getProgramInfoLog(prog) ?? 'Program link failed');
    return prog;
  }

  function array() {
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('Cannot allocate camp geometry');
    arrays.add(vao);
    gl.bindVertexArray(vao);
    return vao;
  }
  function bind(data?: Float32Array<ArrayBuffer>) {
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error('Cannot allocate camp buffer');
    buffers.add(buffer);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    if (data) gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return buffer;
  }
  function attr(i: number, n: number, stride: number, start: number, div = 0) {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, n, gl.FLOAT, false, stride * 4, start * 4);
    gl.vertexAttribDivisor(i, div);
  }

  try {
    const program = compileProgram(vertex, firelight);

    // Optional soft bloom post-process pipeline (safely degrades to direct draw if unsupported).
    let postBroken = false;
    let brightProg: WebGLProgram | null = null;
    let blurProg: WebGLProgram | null = null;
    let compositeProg: WebGLProgram | null = null;
    let quadVao: WebGLVertexArrayObject | null = null;
    let brightSrc: WebGLUniformLocation | null = null;
    let blurSrc: WebGLUniformLocation | null = null;
    let blurDir: WebGLUniformLocation | null = null;
    let compScene: WebGLUniformLocation | null = null;
    let compBloom: WebGLUniformLocation | null = null;
    let compDusk: WebGLUniformLocation | null = null;

    try {
      brightProg = compileProgram(postVertex, brightFrag);
      blurProg = compileProgram(postVertex, blurFrag);
      compositeProg = compileProgram(postVertex, compositeFrag);
      quadVao = array();
      bind(new Float32Array([-1, -1, 3, -1, -1, 3]));
      attr(0, 2, 2, 0);
      brightSrc = gl.getUniformLocation(brightProg, 'src');
      blurSrc = gl.getUniformLocation(blurProg, 'src');
      blurDir = gl.getUniformLocation(blurProg, 'stepDir');
      compScene = gl.getUniformLocation(compositeProg, 'sceneTex');
      compBloom = gl.getUniformLocation(compositeProg, 'bloomTex');
      compDusk = gl.getUniformLocation(compositeProg, 'dusk');
    } catch {
      postBroken = true;
    }

    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);

    interface BloomTargets {
      w: number;
      h: number;
      bw: number;
      bh: number;
      sceneFb: WebGLFramebuffer;
      sceneTex: WebGLTexture;
      depthRb: WebGLRenderbuffer;
      bloomFbA: WebGLFramebuffer;
      bloomTexA: WebGLTexture;
      bloomFbB: WebGLFramebuffer;
      bloomTexB: WebGLTexture;
    }
    let post: BloomTargets | null = null;

    function unbindTextures() {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }

    function releasePost() {
      if (!post) return;
      unbindTextures();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      for (const fb of [post.sceneFb, post.bloomFbA, post.bloomFbB]) {
        gl.deleteFramebuffer(fb);
        framebuffers.delete(fb);
      }
      for (const tex of [post.sceneTex, post.bloomTexA, post.bloomTexB]) {
        gl.deleteTexture(tex);
        textures.delete(tex);
      }
      gl.deleteRenderbuffer(post.depthRb);
      renderbuffers.delete(post.depthRb);
      post = null;
    }

    function makeColorTex(w: number, h: number) {
      const tex = gl.createTexture();
      if (!tex) return null;
      textures.add(tex);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.bindTexture(gl.TEXTURE_2D, null);
      return tex;
    }

    function ensurePost(w: number, h: number): BloomTargets | null {
      if (postBroken || !brightProg || !blurProg || !compositeProg || !quadVao || w < 4 || h < 4) return null;
      const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
      if (maxSize && (w > maxSize || h > maxSize)) return null;
      if (post && post.w === w && post.h === h) return post;
      releasePost();
      const bw = Math.max(2, Math.floor(w / 4));
      const bh = Math.max(2, Math.floor(h / 4));
      const sceneFb = gl.createFramebuffer();
      const bloomFbA = gl.createFramebuffer();
      const bloomFbB = gl.createFramebuffer();
      const depthRb = gl.createRenderbuffer();
      const sceneTex = makeColorTex(w, h);
      const bloomTexA = makeColorTex(bw, bh);
      const bloomTexB = makeColorTex(bw, bh);
      if (!sceneFb || !bloomFbA || !bloomFbB || !depthRb || !sceneTex || !bloomTexA || !bloomTexB) {
        postBroken = true;
        return null;
      }
      framebuffers.add(sceneFb);
      framebuffers.add(bloomFbA);
      framebuffers.add(bloomFbB);
      renderbuffers.add(depthRb);

      gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sceneTex, 0);
      gl.bindRenderbuffer(gl.RENDERBUFFER, depthRb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);
      const okScene = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;

      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFbA);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, bloomTexA, 0);
      const okA = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;

      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomFbB);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, bloomTexB, 0);
      const okB = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;

      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      unbindTextures();
      if (!okScene || !okA || !okB) {
        post = { w, h, bw, bh, sceneFb, sceneTex, depthRb, bloomFbA, bloomTexA, bloomFbB, bloomTexB };
        releasePost();
        postBroken = true;
        return null;
      }
      post = { w, h, bw, bh, sceneFb, sceneTex, depthRb, bloomFbA, bloomTexA, bloomFbB, bloomTexB };
      return post;
    }

    function terrain(data: Float32Array<ArrayBuffer>) {
      const vao = array(),
        mesh = bind(data);
      attr(0, 3, 6, 0);
      attr(1, 3, 6, 3);
      return { vao, mesh, count: data.length / 6 };
    }
    // An infinite-traveling floor quad recentered on the camera each frame covers all terrain seamlessly to the horizon.
    const ground = terrain(
      new Float32Array(
        [-2600, -2600, 2600, -2600, 2600, 2600, -2600, -2600, 2600, 2600, -2600, 2600].flatMap((value, i, a) =>
          i % 2 ? [] : [value, 0, a[i + 1], 0.65, 0.36, 0.29],
        ),
      ),
    );
    // A null entry remembers open terrain without allocating a VAO or buffer.
    const cache = new Map<string, ReturnType<typeof terrain> | null>();
    const campKeys = new WeakMap<CampModel, string>();
    let revision = 0;
    const parts = array(),
      sphere = sphereMesh();
    bind(sphere);
    attr(0, 3, 3, 0);
    const buffer = bind();
    for (let i = 0; i < 4; i++) attr(i + 2, i === 3 ? 2 : 3, 11, i * 3, 1);

    const uniform = (name: string) => gl.getUniformLocation(program, name);
    const view = uniform('view'),
      offset = uniform('offset'),
      size = uniform('size'),
      feet = uniform('feet[0]'),
      population = uniform('population'),
      tents = uniform('tents'),
      trees = uniform('trees'),
      tileOrigin = uniform('tileOrigin'),
      base = uniform('base'),
      time = uniform('time'),
      dusk = uniform('dusk'),
      stoke = uniform('stoke'),
      campRadius = uniform('campRadius'),
      campStyle = uniform('campStyle'),
      campSeed = uniform('campSeed'),
      campSitesLoc = uniform('campSites[0]'),
      campCountLoc = uniform('campCount'),
      trailEdgesLoc = uniform('trailEdges[0]'),
      trailCountLoc = uniform('trailCount'),
      hoveredCampLoc = uniform('hoveredCamp'),
      focusRing = uniform('focusRing'),
      actor = uniform('actor');

    const preview = planCamp('default');
    let firstFrame = true;
    let poses = new Map<string, CrewPose>();

    function draw(scene: Room, seconds: number, speaking = false, customScenery = false, fx?: CampFxInput) {
      const { width, height, cos, sin, scale, ox, oy, night } = scene;
      const w = gl.drawingBufferWidth,
        h = gl.drawingBufferHeight;
      if (w < 1 || h < 1 || width < 1 || height < 1) return;
      const duskVal = scene.timeOfDay ?? (night ? 1 : 0);
      const stokeVal = scene.reducedMotion ? 0 : (fx?.stoke ?? 0);
      const targets = customScenery ? null : ensurePost(w, h);

      unbindTextures();
      gl.bindFramebuffer(gl.FRAMEBUFFER, targets ? targets.sceneFb : null);
      gl.viewport(0, 0, w, h);
      gl.enable(gl.DEPTH_TEST);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(program);
      gl.uniform4f(view, cos, sin, (scale * 2) / width, (scale * 2) / height);

      // Invert the projection once to find the camera's world center for infinite ground & tile streaming.
      const centerX = scale > 0.01 ? -(ox * cos + 2 * oy * sin) / scale : 0,
        centerZ = scale > 0.01 ? (ox * sin - 2 * oy * cos) / scale : 0;

      const fires = scene.fires?.length ? scene.fires : [{ site: 'default', x: 0, z: 0, start: 0, model: preview }];

      // Upload active camp positions & minimum-spanning-tree bush trail network for seamless world-space rendering.
      const campPosBuf = new Float32Array(24);
      const nCamps = Math.min(12, fires.length);
      for (let i = 0; i < nCamps; i++) {
        campPosBuf[i * 2] = fires[i].x;
        campPosBuf[i * 2 + 1] = fires[i].z;
      }
      const trailBuf = new Float32Array(40);
      const trailTuples: [number, number, number, number][] = [];
      let nTrails = 0;
      if (nCamps > 1) {
        const visited = new Uint8Array(nCamps);
        visited[0] = 1;
        for (let step = 1; step < nCamps && nTrails < 10; step++) {
          let bestU = -1,
            bestV = -1,
            bestD = Infinity;
          for (let u = 0; u < nCamps; u++) {
            if (!visited[u]) continue;
            for (let v = 0; v < nCamps; v++) {
              if (visited[v]) continue;
              const d = Math.hypot(fires[u].x - fires[v].x, fires[u].z - fires[v].z);
              if (d < bestD) {
                bestD = d;
                bestU = u;
                bestV = v;
              }
            }
          }
          if (bestV < 0) break;
          visited[bestV] = 1;
          trailBuf[nTrails * 4] = fires[bestU].x;
          trailBuf[nTrails * 4 + 1] = fires[bestU].z;
          trailBuf[nTrails * 4 + 2] = fires[bestV].x;
          trailBuf[nTrails * 4 + 3] = fires[bestV].z;
          trailTuples.push([fires[bestU].x, fires[bestU].z, fires[bestV].x, fires[bestV].z]);
          nTrails++;
        }
      }
      if (campSitesLoc) gl.uniform2fv(campSitesLoc, campPosBuf);
      if (campCountLoc) gl.uniform1i(campCountLoc, nCamps);
      if (trailEdgesLoc) gl.uniform4fv(trailEdgesLoc, trailBuf);
      if (trailCountLoc) gl.uniform1i(trailCountLoc, nTrails);
      if (hoveredCampLoc) {
        const hc = fx?.hoveredCampSite ? fires.find((f) => f.site === fx.hoveredCampSite) : undefined;
        gl.uniform3f(hoveredCampLoc, hc?.x ?? 0, hc?.z ?? 0, hc ? 1 : 0);
      }

      if (!customScenery) {
        const gx = Math.round(centerX / tile.x) * tile.x;
        const gz = Math.round(centerZ / tile.z) * tile.z;
        const gpx = ox + scale * (gx * cos - gz * sin);
        const gpy = oy + scale * 0.5 * (gz * cos + gx * sin);
        gl.uniform1i(actor, 0);
        gl.uniform2f(offset, (gpx * 2) / width, (-gpy * 2) / height);
        gl.uniform2f(size, w, h);
        gl.uniform1f(time, seconds);
        gl.uniform1f(dusk, duskVal);
        gl.uniform1f(stoke, 0);
        gl.uniform1f(campRadius, 4.6);
        gl.uniform1f(campStyle, 0);
        gl.uniform1f(campSeed, 0);
        gl.uniform3f(focusRing, 99, 99, 0);
        gl.uniform1i(population, 0);
        gl.uniform1i(base, 1);
        gl.uniform2f(tileOrigin, gx, gz);
        gl.bindVertexArray(ground.vao);
        gl.drawArrays(gl.TRIANGLES, 0, ground.count);
      }
      const visible = new Set<string>();
      function drawSite(site: string, x: number, z: number, layout?: CampModel) {
        visible.add(site);
        let camp = cache.get(site);
        if (camp === undefined) {
          const mesh = layout ? clearing(site, layout) : outbackBushland(site, x, z);
          camp = mesh.length ? terrain(mesh) : null;
          cache.set(site, camp);
        }
        if (!camp) return;
        gl.uniform2f(tileOrigin, x, z);
        gl.bindVertexArray(camp.vao);
        gl.drawArrays(gl.TRIANGLES, 0, camp.count);
      }
      if (!customScenery) {
        const halfWidth = width / (2 * scale),
          halfDepth = height / scale + 2;
        const dx = Math.abs(cos) * halfWidth + Math.abs(sin) * halfDepth + tile.x / 2;
        const dz = Math.abs(sin) * halfWidth + Math.abs(cos) * halfDepth + tile.z / 2;
        gl.uniform1i(base, 1);
        if (width > 1 && height > 1 && scale > 1.4 && 4 * dx * dz < 220 * tile.x * tile.z) {
          for (let col = Math.floor((centerX - dx) / tile.x); col <= Math.ceil((centerX + dx) / tile.x); col++) {
            for (let row = Math.floor((centerZ - dz) / tile.z); row <= Math.ceil((centerZ + dz) / tile.z); row++) {
              const x = col * tile.x,
                z = row * tile.z;
              // Skip bushland tiles that overlap any organically positioned workspace camp clearing.
              if (fires.some((f) => Math.abs(x - f.x) < tile.x * 0.72 && Math.abs(z - f.z) < tile.z * 0.72)) continue;
              const px = ox + scale * (x * cos - z * sin),
                py = oy + scale * 0.5 * (z * cos + x * sin);
              if (Math.abs(px) > width / 2 + scale * 28 || Math.abs(py) > height / 2 + scale * 22) continue;
              gl.uniform2f(offset, (2 * px) / width, (-2 * py) / height);
              drawSite(`bush:${col}:${row}`, x, z);
            }
          }
        }
        gl.uniform1i(base, 0);
        // Rustic gum-timber bush footbridges automatically spanning the Outback river wherever trails cross water!
        if (trailTuples.length) {
          const bridgeKey = 'bridges:' + trailTuples.map((e) => e.map((v) => Math.round(v * 2)).join(',')).join('|');
          visible.add(bridgeKey);
          let bridges = cache.get(bridgeKey);
          if (bridges === undefined) {
            const mesh = worldBridgesMesh(trailTuples);
            bridges = mesh.length ? terrain(mesh) : null;
            cache.set(bridgeKey, bridges);
          }
          if (bridges) {
            gl.uniform1i(actor, 0);
            gl.uniform2f(offset, (ox * 2) / width, (-oy * 2) / height);
            gl.uniform2f(tileOrigin, 0, 0);
            gl.bindVertexArray(bridges.vao);
            gl.drawArrays(gl.TRIANGLES, 0, bridges.count);
          }
        }
      }
      const next = new Map<string, CrewPose>();
      const worldSignals: WorldCampSignal[] = [];
      fires.forEach(({ site, x, z, start, model = preview }, index) => {
        const px = ox + scale * (x * cos - z * sin),
          py = oy + scale * 0.5 * (z * cos + x * sin);
        if (Math.abs(px) > width / 2 + scale * 28 || Math.abs(py) > height / 2 + scale * 22) return;
        const fireStoke = !fx?.stokeSite || fx.stokeSite === site ? stokeVal : 0;
        const localCursor = fx?.cursor ? { x: fx.cursor.x - x, z: fx.cursor.z - z } : undefined;
        const crew = scene.crew.slice(start, fires[index + 1]?.start).map((a) => ({
          ...a,
          x: a.x - x,
          z: a.z - z,
          faceX: a.faceX !== undefined ? a.faceX - x : undefined,
          faceZ: a.faceZ !== undefined ? a.faceZ - z : undefined,
          hovered: Boolean(a.id && fx?.hoveredId === a.id),
          reactAge: a.id ? fx?.reacts?.get(a.id) : undefined,
          cursor: localCursor,
        }));
        gl.uniform2f(offset, (px * 2) / width, (-py * 2) / height);
        gl.uniform2f(size, w, h);
        const centers = new Float32Array(campCapacity * 2).fill(99);
        gl.uniform1i(population, crew.length);
        for (const [uniformLoc, sites] of [
          [tents, model.tents],
          [trees, model.trees],
        ] as const) {
          gl.uniform4f(uniformLoc, sites[0]?.x ?? 99, sites[0]?.z ?? 99, sites[1]?.x ?? 99, sites[1]?.z ?? 99);
        }
        const instances = posedCrew(
          { ...scene, crew, focus: scene.focus === null ? null : scene.focus - start },
          seconds,
          speaking,
          model,
          poses,
          next,
        );
        const liveById = new Map<string, { x: number; y: number; z: number }>();
        let ringX = 99,
          ringZ = 99,
          ringAmt = 0;
        crew.forEach((a, i) => {
          if (!a.name) return;
          const live = next.get(a.id ?? String(i));
          const lx = live?.x ?? a.x;
          const ly = live?.y ?? a.y ?? 0;
          const lz = live?.z ?? a.z;
          if (a.id) liveById.set(a.id, { x: lx, y: ly, z: lz });
          const isFocused = scene.focus !== null && scene.focus - start === i;
          if ((a.hovered || isFocused) && ly < 0.65 && a.habitat !== 'pond') {
            if (a.hovered || ringAmt < 0.5) {
              ringX = lx;
              ringZ = lz;
              ringAmt = a.hovered ? 0.95 : 0.62;
            }
          }
          // Skip harsh dark ground contact shadow under airborne/perched critters or swimming platypus!
          if (ly > 0.65 || a.habitat === 'pond') return;
          centers.set([lx, lz], i * 2);
        });
        gl.uniform2fv(feet, centers);
        gl.uniform1f(time, seconds);
        gl.uniform1f(dusk, duskVal);
        gl.uniform1f(stoke, fireStoke);
        gl.uniform1f(campRadius, model.radius || 4.6);
        const signature = isSignatureCamp(model.key, model.radius || 4.6);
        gl.uniform1f(campStyle, signature ? 1 : 0);
        gl.uniform1f(campSeed, campSeedValue(model.key));
        gl.uniform3f(focusRing, ringX, ringZ, ringAmt);
        worldSignals.push({
          x,
          z,
          active: crew.filter((a) => a.running).length,
          attention: crew.filter((a) => a.attention).length,
          hovered: fx?.hoveredCampSite === site,
        });
        if (!customScenery) {
          gl.uniform1i(actor, 0);
          let key = campKeys.get(model);
          if (!key) {
            key = 'camp:' + revision++;
            campKeys.set(model, key);
          }
          drawSite(key, x, z, model);
        }
        let upload = instances;
        if (!customScenery && !scene.reducedMotion) {
          const arcs: CampHandoffArc[] = [];
          for (const h of fx?.handoffs ?? []) {
            const from = h.fromId === '__fire__' ? { x: 0, y: 0.35, z: 0 } : liveById.get(h.fromId);
            const to = liveById.get(h.toId);
            if (from && to) {
              arcs.push({
                fromX: from.x,
                fromY: from.y,
                fromZ: from.z,
                toX: to.x,
                toY: to.y,
                toZ: to.z,
                progress: h.progress,
                tone: h.tone,
              });
            }
          }
          const bursts: CampSparkBurst[] = [];
          for (const b of fx?.bursts ?? []) {
            if (b.id) {
              const p = liveById.get(b.id);
              if (p) bursts.push({ x: p.x, y: p.y, z: p.z, age: b.age, tone: b.tone });
            } else if (
              b.x !== undefined &&
              b.z !== undefined &&
              Math.abs(b.x - x) < tile.x * 0.5 &&
              Math.abs(b.z - z) < tile.z * 0.5
            ) {
              bursts.push({ x: b.x - x, y: b.y ?? 0, z: b.z - z, age: b.age, tone: b.tone });
            }
          }
          const extra = campEffects(seconds, fireStoke, arcs, bursts, {
            dusk: duskVal,
            compact: signature,
            festoons: campFestoonsFor(model),
          });
          if (extra.length) {
            const combined = new Float32Array(instances.length + extra.length);
            combined.set(instances, 0);
            combined.set(extra, instances.length);
            upload = combined;
          }
        }
        gl.bindVertexArray(parts);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, upload, gl.DYNAMIC_DRAW);
        gl.uniform1i(actor, 1);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, sphere.length / 3, upload.length / 11);
      });
      // Living world-space atmosphere: campfire smoke for active camps, attention lanterns, and cockatoo flocks.
      if (!customScenery && !scene.reducedMotion && worldSignals.length > 0) {
        const wfx = worldEffects(seconds, worldSignals, duskVal, fires.length > 1 && scale < 24);
        if (wfx.length) {
          gl.uniform2f(offset, (ox * 2) / width, (-oy * 2) / height);
          gl.uniform2f(tileOrigin, 0, 0);
          gl.uniform1i(actor, 1);
          gl.bindVertexArray(parts);
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
          gl.bufferData(gl.ARRAY_BUFFER, wfx, gl.DYNAMIC_DRAW);
          gl.drawArraysInstanced(gl.TRIANGLES, 0, sphere.length / 3, wfx.length / 11);
        }
      }
      poses = next;

      // Soft WebGL2 Bloom & Filmic Composite Pass.
      if (targets && brightProg && blurProg && compositeProg && quadVao) {
        gl.disable(gl.DEPTH_TEST);
        gl.bindVertexArray(quadVao);

        // 1. Bright extract -> bloomFbA
        gl.bindFramebuffer(gl.FRAMEBUFFER, targets.bloomFbA);
        gl.viewport(0, 0, targets.bw, targets.bh);
        gl.useProgram(brightProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, targets.sceneTex);
        gl.uniform1i(brightSrc, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // 2. Horizontal Gaussian blur -> bloomFbB
        gl.bindFramebuffer(gl.FRAMEBUFFER, targets.bloomFbB);
        gl.useProgram(blurProg);
        gl.bindTexture(gl.TEXTURE_2D, targets.bloomTexA);
        gl.uniform1i(blurSrc, 0);
        gl.uniform2f(blurDir, 1.35 / targets.bw, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // 3. Vertical Gaussian blur -> bloomFbA
        gl.bindFramebuffer(gl.FRAMEBUFFER, targets.bloomFbA);
        gl.bindTexture(gl.TEXTURE_2D, targets.bloomTexB);
        gl.uniform2f(blurDir, 0, 1.35 / targets.bh);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // 4. Second soft wide pass for dreamy diorama halo
        gl.bindFramebuffer(gl.FRAMEBUFFER, targets.bloomFbB);
        gl.bindTexture(gl.TEXTURE_2D, targets.bloomTexA);
        gl.uniform2f(blurDir, 2.5 / targets.bw, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.bindFramebuffer(gl.FRAMEBUFFER, targets.bloomFbA);
        gl.bindTexture(gl.TEXTURE_2D, targets.bloomTexB);
        gl.uniform2f(blurDir, 0, 2.5 / targets.bh);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // 5. Final composite onto screen
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, w, h);
        gl.useProgram(compositeProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, targets.sceneTex);
        gl.uniform1i(compScene, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, targets.bloomTexA);
        gl.uniform1i(compBloom, 1);
        gl.uniform1f(compDusk, duskVal);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        unbindTextures();
        gl.enable(gl.DEPTH_TEST);
      }

      for (const [key, entry] of cache) {
        if (visible.has(key)) continue;
        cache.delete(key);
        if (!entry) continue;
        gl.deleteVertexArray(entry.vao);
        arrays.delete(entry.vao);
        gl.deleteBuffer(entry.mesh);
        buffers.delete(entry.mesh);
      }
      if (firstFrame) {
        const err = gl.getError();
        if (err !== gl.NO_ERROR) {
          if (targets) {
            releasePost();
            postBroken = true;
          } else {
            throw new Error(`Camp draw failed (0x${err.toString(16)})`);
          }
        }
        firstFrame = false;
      }
    }
    return { draw, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
