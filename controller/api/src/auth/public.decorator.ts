import { SetMetadata } from '@nestjs/common';

export const PUBLIC_ROUTE_KEY = 'controller:public-route';

/** Marks a route that must stay reachable without a controller session. */
export const Public = () => SetMetadata(PUBLIC_ROUTE_KEY, true);
