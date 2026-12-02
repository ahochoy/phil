import { AsyncLocalStorage } from "node:async_hooks";
import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons";

// LangGraph's interrupt() and config propagation need AsyncLocalStorage. Outside Node, LangChain falls back to a
// mock that loses the graph context ("Called interrupt() outside the context of a graph"). Workers has the real
// thing under nodejs_compat, so register it. Import this module for its side effect before running any graph.
AsyncLocalStorageProviderSingleton.initializeGlobalInstance(new AsyncLocalStorage());
