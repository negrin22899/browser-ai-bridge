import { useNavigate } from 'react-router-dom';
import Providers from './Providers';
import PermissionPrompt from '../components/PermissionPrompt';

export default function Wizard() {
  const navigate = useNavigate();
  return <div className="h-full overflow-y-auto p-6 md:p-10 bg-surface"><Providers onConnected={() => navigate('/connect')} /><PermissionPrompt /></div>;
}
