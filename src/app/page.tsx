import Link from "next/link";

export default function Home() {
  return (
    <div className="h-screen w-screen bg-gray-50 flex items-center justify-center">
      <div className="text-center">
        <h1 className="text-4xl font-bold text-gray-900 mb-4">Multifactors Sales Monitoring</h1>
        <p className="text-lg text-gray-600 mb-8">Real-time monitoring for Multifactors Sales projects</p>
        <Link
          href="/dashboard"
          className="inline-flex items-center px-6 py-3 text-blue-600 bg-transparent border border-blue-600 font-medium rounded-lg hover:bg-blue-50 transition-colors"
        >
          Go to Dashboard
        </Link>
      </div>
    </div>
  );
}
