import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import {AboutBlankCloaker} from './components/AboutBlankCloaker.tsx';
import {isAboutBlankPath} from './core/aboutBlankCloaker.ts';
import './index.css';

const RootComponent = isAboutBlankPath(window.location.pathname) ? AboutBlankCloaker : App;

createRoot(document.getElementById('root')!).render(<RootComponent />);
