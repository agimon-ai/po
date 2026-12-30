export const STYLE_SYSTEM_TYPES = {
  // Tools
  ListThemesTool: Symbol.for('StyleSystem:ListThemesTool'),
  GetCSSClassesTool: Symbol.for('StyleSystem:GetCSSClassesTool'),
  GetComponentVisualTool: Symbol.for('StyleSystem:GetComponentVisualTool'),
  ListSharedComponentsTool: Symbol.for('StyleSystem:ListSharedComponentsTool'),
  ListAppComponentsTool: Symbol.for('StyleSystem:ListAppComponentsTool'),

  // Services
  ThemeServiceFactory: Symbol.for('StyleSystem:ThemeServiceFactory'),
  CSSClassesServiceFactory: Symbol.for('StyleSystem:CSSClassesServiceFactory'),
  StoriesIndexService: Symbol.for('StyleSystem:StoriesIndexService'),
  GetUiComponentService: Symbol.for('StyleSystem:GetUiComponentService'),
  AppComponentsService: Symbol.for('StyleSystem:AppComponentsService'),

  // Factories (bound as constant values)
  StoriesIndexFactory: Symbol.for('StyleSystem:StoriesIndexFactory'),
  RendererFactory: Symbol.for('StyleSystem:RendererFactory'),

  // Config values
  StyleSystemConfigLoader: Symbol.for('StyleSystem:StyleSystemConfigLoader'),
  StyleSystemHost: Symbol.for('StyleSystem:Host'),
  WorkspaceRoot: Symbol.for('StyleSystem:WorkspaceRoot'),
  DefaultThemePath: Symbol.for('StyleSystem:DefaultThemePath'),
  GetUiComponentServiceConfig: Symbol.for('StyleSystem:GetUiComponentServiceConfig'),
  AppComponentsServiceConfig: Symbol.for('StyleSystem:AppComponentsServiceConfig'),
} as const;
