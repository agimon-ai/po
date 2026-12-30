import { Component, useCallback, useEffect, useState, type ComponentType, type ErrorInfo, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

const FALLBACK_MESSAGE = 'Po could not finish starting. Try again.';

export function startupErrorMessage(error: unknown, fallback = FALLBACK_MESSAGE): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return fallback;
}

export interface StartupFailureViewProps {
  readonly message: string;
  readonly onRetry: () => void;
}

/** Plain React Native recovery view so startup failures stay usable without theme or crypto modules. */
export function StartupFailureView({ message, onRetry }: StartupFailureViewProps) {
  return (
    <View style={styles.container}>
      <Text accessibilityRole="header" style={styles.title}>
        {/* no-untranslated-jsx: ignore - pre-crypto recovery view cannot import i18n/core modules. */}
        Po could not start
      </Text>
      <Text accessibilityRole="alert" style={styles.message}>
        {message}
      </Text>
      <Pressable
        accessibilityRole="button"
        // no-untranslated-jsx: ignore - pre-crypto recovery view cannot import i18n/core modules.
        accessibilityLabel="Try again"
        onPress={onRetry}
        style={({ pressed }) => [styles.button, pressed ? styles.buttonPressed : null]}
      >
        {/* no-untranslated-jsx: ignore - pre-crypto recovery view cannot import i18n/core modules. */}
        <Text style={styles.buttonText}>Try again</Text>
      </Pressable>
    </View>
  );
}

interface StartupErrorBoundaryProps {
  readonly children: ReactNode;
  readonly onRetry: () => void;
  readonly onError?: (error: Error, info: ErrorInfo) => void;
}

interface StartupErrorBoundaryState {
  readonly error: string | undefined;
}

export class StartupErrorBoundary extends Component<StartupErrorBoundaryProps, StartupErrorBoundaryState> {
  override state: StartupErrorBoundaryState = { error: undefined };

  static getDerivedStateFromError(error: unknown): StartupErrorBoundaryState {
    return { error: startupErrorMessage(error) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info);
  }

  private readonly handleRetry = () => {
    this.setState({ error: undefined });
    this.props.onRetry();
  };

  override render(): ReactNode {
    if (this.state.error !== undefined) {
      return <StartupFailureView message={this.state.error} onRetry={this.handleRetry} />;
    }
    return this.props.children;
  }
}

export type StartupState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly Component: ComponentType }
  | { readonly status: 'failed'; readonly message: string };

export interface StartupBootstrapProps {
  readonly load: () => Promise<ComponentType>;
  readonly initialError?: string;
  readonly onError?: (error: unknown) => void;
}

export function StartupBootstrap({ load, initialError, onError }: StartupBootstrapProps) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<StartupState>(() =>
    initialError !== undefined ? { status: 'failed', message: initialError } : { status: 'loading' },
  );

  useEffect(() => {
    if (attempt === 0 && initialError !== undefined) return;
    let cancelled = false;
    setState({ status: 'loading' });
    void load()
      .then((Component) => {
        if (!cancelled) setState({ status: 'ready', Component });
      })
      .catch((error: unknown) => {
        onError?.(error);
        if (!cancelled) setState({ status: 'failed', message: startupErrorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt, initialError, load, onError]);

  const retry = useCallback(() => {
    setAttempt((count) => count + 1);
  }, []);

  if (state.status === 'failed') {
    return <StartupFailureView message={state.message} onRetry={retry} />;
  }
  if (state.status === 'loading') return null;

  const AppComponent = state.Component;
  return (
    <StartupErrorBoundary
      onRetry={retry}
      onError={(error) => {
        onError?.(error);
      }}
    >
      <AppComponent />
    </StartupErrorBoundary>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    backgroundColor: '#0e0f11',
  },
  title: {
    fontSize: 18,
    fontWeight: '600',
    color: '#f4f4f5',
    marginBottom: 8,
    textAlign: 'center',
  },
  message: {
    fontSize: 14,
    color: '#a1a1aa',
    marginBottom: 24,
    textAlign: 'center',
  },
  button: {
    minHeight: 44,
    minWidth: 140,
    paddingHorizontal: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#f4f4f5',
  },
  buttonPressed: {
    opacity: 0.85,
  },
  buttonText: {
    fontSize: 15,
    fontWeight: '600',
    color: '#0e0f11',
  },
});
