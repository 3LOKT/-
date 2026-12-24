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
          className="flex min-h-screen items-center justify-center bg-[#06080D] p-6 text-[#E6ECF5]"
        >
          <div className="w-full max-w-md rounded-2xl border border-white/[0.1] bg-[#0B0F17] p-6 text-center space-y-4">
            <h2 className="text-base font-semibold text-[#F8FAFC]">
              تعذر تحميل إحدى العمليات السحابية
            </h2>
            <p className="text-xs leading-relaxed text-[#94A3B8]">{this.state.message}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center gap-2 rounded-lg bg-[#4F8BFF] px-4 py-2 text-xs font-semibold text-white hover:bg-[#3B78F5]"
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
