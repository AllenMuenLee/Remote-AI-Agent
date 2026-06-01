import fs from 'fs';
import os from 'os';
import path from 'path';

export interface Project {
  id: string;
  name: string;
  path: string;
}

interface Config {
  projects: Project[];
}

const projectIdFromName = (name: string): string => {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || 'project';
};

const loadProjectsFromDirectory = (projectsRoot: string): Project[] => {
  const entries = fs.readdirSync(projectsRoot, { withFileTypes: true });
  const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);

  const usedIds = new Set<string>();
  const projects = directories
    .sort((a, b) => a.localeCompare(b))
    .map((dirName) => {
      const baseId = projectIdFromName(dirName);
      let id = baseId;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${baseId}-${suffix}`;
        suffix += 1;
      }
      usedIds.add(id);

      return {
        id,
        name: dirName,
        path: path.join(projectsRoot, dirName),
      };
    });

  return projects;
};

const getProjectsRoot = (): string | null => {
  if (process.env.PROJECTS_ROOT) {
    return process.env.PROJECTS_ROOT;
  }

  const documentsPath = path.join(os.homedir(), 'Documents');
  const lowerCasePath = path.join(documentsPath, 'projects');
  if (fs.existsSync(lowerCasePath)) {
    return lowerCasePath;
  }

  const titleCasePath = path.join(documentsPath, 'Projects');
  if (fs.existsSync(titleCasePath)) {
    return titleCasePath;
  }

  return null;
};

export const loadProjects = (): Project[] => {
  const projectsRoot = getProjectsRoot();
  if (projectsRoot) {
    try {
      return loadProjectsFromDirectory(projectsRoot);
    } catch (err) {
      console.error(`[ERROR] Failed to read projects directory at ${projectsRoot}:`, err);
      return [];
    }
  }

  const configPath = path.join(process.cwd(), 'projects.json');
  if (!fs.existsSync(configPath)) {
    console.warn(
      `[WARN] No projects directory found under Documents/projects and projects.json not found at ${configPath}. Using empty projects list.`
    );
    return [];
  }
  try {
    const data = fs.readFileSync(configPath, 'utf8');
    const config: Config = JSON.parse(data);
    return config.projects || [];
  } catch (err) {
    console.error('[ERROR] Failed to parse projects.json:', err);
    return [];
  }
};
