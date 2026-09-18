import { Request, Application } from 'express';
import routes from './routes';
import expressJwt from 'express-jwt'; // 把 JWT 的 payload 部分赋值于 req.user

import { config } from './config';
import { issuer, audience } from './auth/utils';

/**
 * Get token from header or query string.
 */
function getToken(req: Request): string | null {
  if (req.headers.authorization && req.headers.authorization.split(' ')[0] === 'Bearer') {
      return req.headers.authorization.split(' ')[1];
  } else if (req.query && req.query.token) {
    return req.query.token as string;
  }
  return null;
}


function configApiToApp(app: Application): void {
  if (config.auth) {
    // expressJwt 中间件 
    // 验证指定 http 请求的 JsonWebTokens 的有效性, 如果有效就将 JsonWebTokens 的值设置到 req.user 里面, 然后路由到相应的 router
    app.use('/api', expressJwt({ secret: config.jwtsecret, audience: audience, issuer: issuer, getToken, algorithms: ['HS256'] }).unless({ path: ['/api/auth/me', '/api/health'] }));
  }

  app.use('/api', routes);
};

export default configApiToApp;