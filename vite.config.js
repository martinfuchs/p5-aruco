import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import path from 'node:path';

export default defineConfig({
  plugins: [basicSsl()],
  server: {
    host: true,
    port: 5173,
  },
  build: {
    lib: {
      entry: path.resolve(process.cwd(), 'src/index.js'),
      name: 'p5Aruco',
      fileName: () => 'p5.aruco.js',
      formats: ['iife']
    }
  }
});
