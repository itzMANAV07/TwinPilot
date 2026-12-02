import React from "react";

interface Plant3DBoundaryProps {
  onError: (reason: string) => void;
  children: React.ReactNode;
}

interface Plant3DBoundaryState {
  hasError: boolean;
}

/**
 * Error boundary wrapping the lazy 3D scene so any chunk-load or WebGL render
 * failure automatically restores the 2D plant view with an operator notice.
 */
export class Plant3DBoundary extends React.Component<
  Plant3DBoundaryProps,
  Plant3DBoundaryState
> {
  state: Plant3DBoundaryState = { hasError: false };

  static getDerivedStateFromError(): Plant3DBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error): void {
    const message =
      error?.message && error.message.trim().length > 0
        ? error.message
        : "3D renderer failed to load or threw an error.";
    this.props.onError(message);
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return null;
    }
    return this.props.children;
  }
}
