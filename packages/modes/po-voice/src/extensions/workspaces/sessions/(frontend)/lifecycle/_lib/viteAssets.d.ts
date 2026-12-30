declare module '*.js?url' {
  const url: string;
  export default url;
}

declare module '*?worker&url' {
  const url: string;
  export default url;
}

declare module '*.onnx?url' {
  const url: string;
  export default url;
}
