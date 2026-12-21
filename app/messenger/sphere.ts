// Orthographic ray/sphere intersection. Redraw only when the light moves.
export function lightSphere(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl", {
    alpha: false,
    antialias: false,
    powerPreference: "low-power",
  });
  if (!gl) return;
  const program = gl.createProgram();
  if (!program) return;
  function attach(type: number, source: string) {
    const shader = gl!.createShader(type);
    if (!shader) return;
    gl!.shaderSource(shader, source);
    gl!.compileShader(shader);
    gl!.attachShader(program, shader);
    gl!.deleteShader(shader);
  }
  attach(
    gl.VERTEX_SHADER,
    `attribute vec2 p;
 varying vec2 xy;
 void main(){xy=p;gl_Position=vec4(p,0.,1.);}`,
  );
  attach(
    gl.FRAGMENT_SHADER,
    `precision highp float;
 varying vec2 xy;
 uniform vec2 light;
 void main(){
   vec3 n=vec3(xy,sqrt(max(0.,1.-dot(xy,xy))));
   float diffuse=dot(n,normalize(vec3(light,.37)));
   float lat=dot(n,vec3(-.33,.91,.24));
   float band=lat+.019*sin(10.*n.x+lat*15.)+.006*sin(21.*n.z+25.*lat);
   float clouds=.07*sin(31.*band)+.04*sin(69.*band)+.024*sin(138.*band);
   vec3 c=mix(vec3(.073,.044,.235),vec3(.38,.24,.94),smoothstep(-.48,.44,diffuse+clouds));
   c=mix(c,vec3(.62,.86,1.),smoothstep(.25,1.1,diffuse+clouds));
   c+=pow(1.-n.z,3.)*vec3(.69,.54,1.);
   c+=pow(max(0.,diffuse),8.)*vec3(.22,.14,.15);
   gl_FragColor=vec4(c,1.);
 }`,
  );
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return;
  }
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 3, -1, -1, 3]),
    gl.STATIC_DRAW,
  );
  const pos = gl.getAttribLocation(program, "p");
  gl.enableVertexAttribArray(pos);
  gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
  const light = gl.getUniformLocation(program, "light");
  let frame = 0,
    x = -0.55,
    y = 0.66;
  function draw() {
    frame = 0;
    gl!.uniform2f(light, x, y);
    gl!.drawArrays(gl!.TRIANGLES, 0, 3);
  }
  function move(e: PointerEvent) {
    x = e.clientX / window.innerWidth - 0.9;
    y = 0.95 - (0.6 * e.clientY) / window.innerHeight;
    if (!frame) frame = requestAnimationFrame(draw);
  }
  draw();
  canvas.hidden = false;
  function hide() {
    canvas.hidden = true;
  }
  canvas.addEventListener("webglcontextlost", hide);
  window.addEventListener("pointermove", move);
  return () => {
    hide();
    window.removeEventListener("pointermove", move);
    canvas.removeEventListener("webglcontextlost", hide);
    cancelAnimationFrame(frame);
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
  };
}
