import { DepDict, DepTree } from './types';

const tabdown = require('./tabdown');
import * as types from './types';

export { parse, parseSbtPluginResults };

// Strips colour and cursor control sequences (CSI), e.g. '\u001b[0m', '\u001b[0J'.
const ANSI_CONTROL_SEQUENCE = /\u001b\[[0-9;?]*[A-Za-z]/g;
const LOG_LEVEL_PREFIX = /^\[([a-z]+)\] ?/;
const TREE_ENTRY = /^[ |]*\+-\S/;
const ROOT_COORDINATE = /^[\w_.\-+]+:[\w_.\-+]+:[\w_.\-+]+( \[S\])?$/;

// sbt 0.13 and 1.x print the dependency tree through the logger, so every line
// starts with '[info] '. sbt 2 prints it straight to stdout with no prefix.
// Lines logged at any other level are never part of the tree.
function removeInfoPrefix(line: string): string | null {
  const prefix = LOG_LEVEL_PREFIX.exec(line);
  if (!prefix) {
    return line;
  }
  return prefix[1] === 'info' ? line.slice(prefix[0].length) : null;
}

function convertStrToTree(lines) {
  const newLines = lines
    .map((line) => removeInfoPrefix(line.replace(ANSI_CONTROL_SEQUENCE, '')))
    .filter(
      (line): line is string =>
        line !== null && (TREE_ENTRY.test(line) || ROOT_COORDINATE.test(line)),
    )
    .map((line) => {
      return line
        .replace(' [S]', '')
        .replace(/\|/g, ' ')
        .replace('+-', '')
        .replace(/\s\s/g, '\t');
    });
  const tree = tabdown.parse(newLines, '\t');
  return tree;
}

function convertCoursierStrToTree(lines) {
  const newLines = lines
    .map((line) => {
      return line.replace(/\u001b\[0m/g, '');
    })
    .filter((line) => {
      if (line.match(/[│├└].*/)) {
        return true;
      }
      if (line.match(/[^\s]+\s\(configurations.*/)) {
        return true;
      }
      return false;
    })
    .map((line) => {
      return line
        .replace(/\│/g, ' ')
        .replace('├─ ', '   ')
        .replace('└─ ', '   ')
        .replace(/\s\s\s/g, '\t');
    });
  const tree = tabdown.parse(newLines, '\t');
  return tree;
}

function walkInTree(toNode, fromNode) {
  if (fromNode.children && fromNode.children.length > 0) {
    for (const j of Object.keys(fromNode.children)) {
      const externalNode = getPackageNameAndVersion(fromNode.children[j].data);
      if (externalNode) {
        const newNode = {
          version: externalNode.version,
          name: externalNode.name,
          dependencies: [],
        };
        toNode.dependencies.push(newNode);
        walkInTree(
          toNode.dependencies[toNode.dependencies.length - 1],
          fromNode.children[j],
        );
      }
    }
  }
  delete toNode.parent;
}

function getPackageNameAndVersion(packageDependency) {
  let version;
  let app;
  if (packageDependency.indexOf('(evicted by:') > -1) {
    return null;
  }
  if (packageDependency.indexOf('->') > -1) {
    return null;
  }
  const splited = packageDependency.split(':');
  version = splited[splited.length - 1];
  app = splited[0] + ':' + splited[1];
  app = app.split('\t').join('');
  app = app.trim();
  version = version.trim();
  return { name: app, version };
}

function convertDepArrayToObject(depsArr) {
  if (!depsArr) {
    return null;
  }
  return depsArr.reduce((acc, dep) => {
    dep.dependencies = convertDepArrayToObject(dep.dependencies);
    acc[dep.name] = dep;
    return acc;
  }, {});
}

function createSnykTree(rootTree, name, version) {
  let snykTree;
  let appTree;
  if (rootTree.root.length === 1) {
    // single build configuration
    // - use parsed package name and version
    // - use single project as root
    appTree = rootTree.root[0];
    snykTree = getPackageNameAndVersion(Object.keys(appTree).pop());
    snykTree.dependencies = [];
  } else {
    // multi build configuration
    // - use provided package name and version
    // - use complete tree as root
    appTree = rootTree;
    snykTree = {
      multiBuild: true, // multi build == fake broken diamond! == beware
      name,
      version,
      dependencies: [],
    };
  }
  walkInTree(snykTree, appTree);
  snykTree.dependencies = convertDepArrayToObject(snykTree.dependencies);
  return snykTree;
}

function getProjectName(root) {
  const app = root.split(' ')[0].trim();
  return { name: app };
}

function createCoursierSnykTree(rootTree, name, version) {
  let snykTree;
  if (rootTree.root.length === 1) {
    // single build configuration
    // - use parsed package name - we don't have version in output
    // - use single project as root
    const appTree = rootTree.root[0];
    snykTree = getProjectName(Object.keys(appTree).pop());
    snykTree.dependencies = [];
    walkInTree(snykTree, appTree);
  } else {
    // multi build configuration
    // - use provided package name and version
    // - use complete tree as root
    const dependencies = rootTree.root.map((appTree) => {
      const subTree: any = getProjectName(Object.keys(appTree).pop());
      subTree.dependencies = [];
      walkInTree(subTree, appTree);
      return subTree;
    });
    snykTree = {
      multiBuild: true, // multi build == fake broken diamond! == beware
      name,
      version,
      dependencies,
    };
  }
  snykTree.dependencies = convertDepArrayToObject(snykTree.dependencies);
  return snykTree;
}

function parse(text, name, version, isCoursier): DepTree {
  if (isCoursier) {
    const coursierRootTree = convertCoursierStrToTree(text);
    return createCoursierSnykTree(coursierRootTree, name, version);
  }

  const rootTree = convertStrToTree(text);
  return createSnykTree(rootTree, name, version);
}

function parseSbtPluginResults(
  sbtOutput: string[],
  packageName: string,
  packageVersion: string,
): DepTree {
  // remove all other output
  const outputStart = 'Snyk Output Start';
  const outputEnd = 'Snyk Output End';
  const sbtProjectOutput = sbtOutput
    .slice(
      sbtOutput.findIndex((line) => line.indexOf(outputStart) != -1) + 1,
      sbtOutput.findIndex((line) => line.indexOf(outputEnd) != -1),
    )
    .join('\n');
  const sbtOutputJson: types.SbtModulesGraph = JSON.parse(sbtProjectOutput);

  if (Object.keys(sbtOutputJson).length === 1) {
    const project = Object.keys(sbtOutputJson)[0];
    return parseSbtPluginProjectResultToDepTree(
      project,
      sbtOutputJson[project],
    );
  }

  const depTree = {
    name: packageName,
    version: packageVersion,
    dependencies: {},
  };

  // iterating over different project
  for (const project of Object.keys(sbtOutputJson)) {
    depTree.dependencies[project] = parseSbtPluginProjectResultToDepTree(
      project,
      sbtOutputJson[project],
    );
  }

  return depTree;
}

const PRODUCTION_SCOPES: string[] = ['compile', 'runtime', 'provided'];

function parseSbtPluginProjectResultToDepTree(
  projectKey: string,
  sbtProjectOutput: types.SbtModulesGraph,
): DepTree {
  const pkgs = Object.keys(sbtProjectOutput.modules).filter((module) => {
    return sbtProjectOutput.modules[module].configurations.some((c) =>
      PRODUCTION_SCOPES.includes(c),
    );
  });

  const getDependenciesFor = (name: string): DepTree => {
    if (!sbtProjectOutput.dependencies[name]) {
      return {
        name,
        version: sbtProjectOutput.modules[name].version,
      };
    }
    const dependencies: DepDict = {};
    for (const subDepName of sbtProjectOutput.dependencies[name]) {
      if (pkgs.indexOf(subDepName) > -1) {
        // dependency is in production configuration
        dependencies[subDepName] = getDependenciesFor(subDepName);
      }
    }
    return {
      name,
      version: sbtProjectOutput.modules[name].version,
      dependencies,
    };
  };

  return getDependenciesFor(projectKey);
}
