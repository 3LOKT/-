import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    message: '',
  };

  public static getDerivedStateFromError(error: Error): State {
    let displayMsg = 'حدث خطأ غير متوقع في واجهة النظام.';
    try {
      const parsed = JSON.parse(error.message) as { error?: string; operationType?: string };
      if (parsed.error) {
        displayMsg = `تعذر إتمام مزامنة السحابة (${parsed.operationType || 'read'}): ${parsed.error}`;
      }
    } catch {
      if (error.message) displayMsg = error.message;
    }
    return { hasError: true, message: displayMsg };
  }

  public componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('App ErrorBoundary caught:', error, info);
  }

  public render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div
          dir="rtl"
          className="flex min-h-screen items-center justify-center bg-[#07090e] p-6 text-[#eaf0fa]"
        >
          <div className="glass-panel w-full max-w-md rounded-[14px] border border-white/[0.08] p-6 text-center space-y-4">
            <h2 className="font-display text-lg font-bold text-white">
              تعذر تحميل إحدى العمليات السحابية
            </h2>
            <p className="text-xs leading-relaxed text-[#eaf0fa]/65">{this.state.message}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="btn-cobalt-solid inline-flex items-center gap-2 rounded-[8px] px-4 py-2 text-xs font-semibold"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>إعادة تحميل اللوحة</span>
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
