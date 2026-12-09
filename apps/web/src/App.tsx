import { MutationCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Route, Routes } from 'react-router';

import { Layout } from './components/Layout';
import { shouldRetryQuery } from './lib/queries';
import { StoreProvider } from './lib/store';
import { Basket } from './pages/Basket';
import { Catalogue } from './pages/Catalogue';
import { Checkout } from './pages/Checkout';
import { NotFound } from './pages/NotFound';
import { OrderDetail } from './pages/OrderDetail';
import { Orders } from './pages/Orders';

export function createQueryClient(): QueryClient {
  return new QueryClient({
    mutationCache: new MutationCache(),
    defaultOptions: {
      queries: { retry: shouldRetryQuery, refetchOnWindowFocus: true },
      // Never retry a mutation automatically: the user retries, with the same idempotency key.
      mutations: { retry: false },
    },
  });
}

const queryClient = createQueryClient();

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <StoreProvider>
        <BrowserRouter>
          <Routes>
            <Route element={<Layout />}>
              <Route index element={<Catalogue />} />
              <Route path="basket" element={<Basket />} />
              <Route path="checkout" element={<Checkout />} />
              <Route path="orders" element={<Orders />} />
              <Route path="orders/:orderId" element={<OrderDetail />} />
              <Route path="*" element={<NotFound />} />
            </Route>
          </Routes>
        </BrowserRouter>
      </StoreProvider>
    </QueryClientProvider>
  );
}
